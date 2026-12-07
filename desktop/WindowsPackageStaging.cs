using System.Buffers.Binary;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Heaven.Desktop;

// A digest binds bytes only. This type is NOT proof of publisher authentication.
// The future activation adapter must separately establish signed provenance.
internal sealed record ExpectedWindowsPackage(Version Version, string SourceSha, long ArchiveBytes, string ArchiveSha256);
internal sealed record StagedWindowsPackage(string DirectoryPath, Version Version, string SourceSha,
    string ArchiveSha256, long PayloadBytes, int FileCount, string ManifestSha256);

// The existing candidate-manifest.json is the only package inventory. This
// target-native adapter adds bounded extraction and exact staged readback;
// no network, process launch, live install mutation or user-data access.
internal static partial class WindowsPackageStaging
{
    private const string ManifestName = "candidate-manifest.json";
    private const string ExecutableName = "HeavenBooksite.exe";
    private const int MaxFiles = 1024, MaxManifestBytes = 1024 * 1024, MaxCentralBytes = 2 * 1024 * 1024;
    private const long MaxArchiveBytes = 256L * 1024 * 1024, MaxPayloadBytes = 512L * 1024 * 1024;
    private const long StorageHeadroom = 256L * 1024 * 1024;
    private static readonly EnumerationOptions AllEntries = new() {
        RecurseSubdirectories = false, IgnoreInaccessible = false, AttributesToSkip = 0
    };
    private sealed record OwnedFile(string Path, long Size, string Sha256);

    [GeneratedRegex(@"\A[a-f0-9]{40}\z", RegexOptions.CultureInvariant)]
    private static partial Regex SourceSha();
    [GeneratedRegex(@"\A[a-f0-9]{64}\z", RegexOptions.CultureInvariant)]
    private static partial Regex DigestSha();
    [GeneratedRegex(@"\A[A-Za-z0-9_. -]{1,100}\z", RegexOptions.CultureInvariant)]
    private static partial Regex PathPart();
    [GeneratedRegex(@"\A(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])\z",
        RegexOptions.CultureInvariant | RegexOptions.IgnoreCase)]
    private static partial Regex DeviceName();

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidDataException(message);
    }

    public static async Task<StagedWindowsPackage> StageAsync(Stream archive, ExpectedWindowsPackage expected,
        string stagingRoot, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        Require(archive.CanRead && archive.CanSeek && expected.Version.Build >= 0 &&
            expected.Version.Revision is -1 or 0 && expected.Version.Major <= 999999999 &&
            expected.Version.Minor <= 999999999 && expected.Version.Build <= 999999999 &&
            SourceSha().IsMatch(expected.SourceSha) && DigestSha().IsMatch(expected.ArchiveSha256) &&
            expected.ArchiveBytes is > 22 and <= MaxArchiveBytes &&
            archive.Length == expected.ArchiveBytes, "Invalid package identity or length.");
        await VerifyArchiveAsync(archive, expected, token);
        var entryCount = await CheckCentralDirectoryAsync(archive, expected.ArchiveBytes, token);

        var root = Path.GetFullPath(stagingRoot);
        AssertPlainDirectory(root);
        string? stage = null;
        try
        {
            long payloadBytes;
            string manifestSha256;
            List<OwnedFile> files;
            Dictionary<string, string> directories;
            using (var zip = new ZipArchive(archive, ZipArchiveMode.Read, leaveOpen: true))
            {
                Require(zip.Entries.Count == entryCount, "ZIP entry count mismatch.");
                var entries = new Dictionary<string, ZipArchiveEntry>(StringComparer.Ordinal);
                foreach (var entry in zip.Entries)
                {
                    var attributes = entry.ExternalAttributes;
                    var unixType = (attributes >> 16) & 0xf000;
                    Require((unixType is 0 or 0x8000) &&
                        (attributes & (int)(FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)) == 0 &&
                        entries.TryAdd(entry.FullName, entry), "Non-regular or duplicate ZIP member.");
                }
                Require(entries.TryGetValue(ManifestName, out var manifest) &&
                    manifest.Length is > 0 and <= MaxManifestBytes, "Invalid package manifest.");
                var manifestBytes = new byte[(int)manifest!.Length];
                await using (var input = manifest.Open())
                {
                    await input.ReadExactlyAsync(manifestBytes.AsMemory(), token);
                    Require(input.ReadByte() == -1, "Manifest length mismatch.");
                }

                (files, directories, payloadBytes) = ReadManifest(manifestBytes, expected);
                Require(entries.Count == files.Count + 1, "ZIP inventory differs from manifest.");
                foreach (var file in files)
                    Require(entries.TryGetValue(file.Path, out var entry) && entry.Length == file.Size,
                        "Missing ZIP member or file length mismatch.");

                // Archive bytes already exist; reserve decompressed bytes plus
                // headroom before any extraction. Download preflight is separate.
                var volume = new DriveInfo(Path.GetPathRoot(root)!);
                Require(volume.AvailableFreeSpace >= payloadBytes + manifestBytes.LongLength + StorageHeadroom,
                    "Insufficient staging capacity.");
                AssertPlainDirectory(root);
                var candidate = Path.Combine(root, "stage-" + Guid.NewGuid().ToString("N"));
                Require(!File.Exists(candidate) && !Directory.Exists(candidate), "Stage name already occupied.");
                Directory.CreateDirectory(candidate);
                AssertPlainDirectory(candidate);
                Require(!Directory.EnumerateFileSystemEntries(candidate, "*", AllEntries).Any(), "Stage is not empty.");
                stage = candidate; // Only this newly created, empty directory is ours.

                foreach (var directory in directories.Values.OrderBy(path => path.Count(c => c == '/')).ThenBy(path => path, StringComparer.Ordinal))
                {
                    token.ThrowIfCancellationRequested();
                    var full = StagePath(stage, directory);
                    AssertPlainDirectory(Path.GetDirectoryName(full)!);
                    Directory.CreateDirectory(full);
                    AssertPlainDirectory(full);
                }
                foreach (var file in files)
                {
                    token.ThrowIfCancellationRequested();
                    var full = StagePath(stage, file.Path);
                    AssertPlainDirectory(Path.GetDirectoryName(full)!);
                    await using var input = entries[file.Path].Open();
                    await using var output = new FileStream(full, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                        65536, FileOptions.Asynchronous | FileOptions.SequentialScan);
                    Require(await HashExactAsync(input, file.Size, output, token) == file.Sha256, "Package file digest mismatch.");
                    await output.FlushAsync(token);
                }
                manifestSha256 = Convert.ToHexString(SHA256.HashData(manifestBytes)).ToLowerInvariant();
                var manifestFile = new OwnedFile(ManifestName, manifestBytes.LongLength, manifestSha256);
                await using (var output = new FileStream(StagePath(stage, ManifestName), FileMode.CreateNew, FileAccess.Write,
                    FileShare.None, 65536, FileOptions.Asynchronous))
                {
                    await output.WriteAsync(manifestBytes.AsMemory(), token);
                    await output.FlushAsync(token);
                }

                // Prove the complete staged filesystem, not just archive entry
                // data. Reject any extra file/directory or reparse point.
                await VerifyStageAsync(stage, files.Append(manifestFile), directories.Values, token);
                await using var exe = OpenRead(StagePath(stage, ExecutableName));
                var header = new byte[2];
                await exe.ReadExactlyAsync(header.AsMemory(), token);
                Require(header[0] == (byte)'M' && header[1] == (byte)'Z', "Invalid executable header.");
            }
            // Recheck the same seekable archive after extraction. Callers should
            // keep a read-only, non-writable handle; this does not lock out a
            // hostile same-user filesystem race or authenticate a publisher.
            await VerifyArchiveAsync(archive, expected, token);
            token.ThrowIfCancellationRequested();
            return new StagedWindowsPackage(stage!, expected.Version, expected.SourceSha,
                expected.ArchiveSha256, payloadBytes, files.Count, manifestSha256);
        }
        catch
        {
            if (stage is not null)
            {
                try
                {
                    // Never follow a newly linked path or remove the staging
                    // root or another stage. Unknown cleanup is an explicit hold.
                    AssertPlainDirectory(stage);
                    foreach (var entry in WalkPlainTree(stage)) { _ = entry; }
                    Directory.Delete(stage, recursive: true);
                }
                catch { throw new IOException("Owned stage cleanup requires reconciliation."); }
            }
            throw;
        }
    }

    // Reuse the same native manifest parser and complete inventory verification
    // after a same-volume promotion and on every selected-version readback.
    // The manifest digest was captured from the authenticated archive. This
    // does not independently authenticate a mutable same-user selection record.
    internal static async Task VerifyInstalledAsync(string directory, Version version, string source,
        string manifestSha256, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        Require(version.Build >= 0 && version.Revision == -1 &&
            SourceSha().IsMatch(source) && DigestSha().IsMatch(manifestSha256), "Invalid installed identity.");
        AssertPlainDirectory(directory);
        var path = StagePath(directory, ManifestName);
        Require((File.GetAttributes(path) &
            (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)) == 0,
            "Unsafe installed manifest.");
        byte[] bytes;
        await using (var stream = OpenRead(path))
        {
            Require(stream.Length is > 0 and <= MaxManifestBytes, "Invalid installed manifest length.");
            bytes = new byte[(int)stream.Length];
            await stream.ReadExactlyAsync(bytes.AsMemory(), token);
            Require(stream.ReadByte() == -1 &&
                Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant() == manifestSha256,
                "Installed manifest digest mismatch.");
        }
        // ReadManifest uses the version and source fields of the identity;
        // there is intentionally no assertion of an archive here.
        var (files, directories, _) = ReadManifest(bytes,
            new ExpectedWindowsPackage(version, source, 0, ""));
        await VerifyStageAsync(directory, files.Append(new OwnedFile(ManifestName, bytes.LongLength, manifestSha256)),
            directories.Values, token);
        token.ThrowIfCancellationRequested();
    }

    private static async Task VerifyArchiveAsync(Stream stream, ExpectedWindowsPackage expected, CancellationToken token)
    {
        stream.Position = 0;
        Require(stream.Length == expected.ArchiveBytes &&
            await HashExactAsync(stream, expected.ArchiveBytes, null, token) == expected.ArchiveSha256,
            "Archive digest mismatch.");
        stream.Position = 0;
    }

    // The current publisher writes ordinary single-disk, comment-free ZIPs
    // under the archive cap. Bound the central directory before ZipArchive
    // builds its entry table. ZIP64 and arbitrary extra records are not needed.
    private static async Task<int> CheckCentralDirectoryAsync(Stream stream, long length, CancellationToken token)
    {
        var end = new byte[22];
        stream.Position = length - end.Length;
        await stream.ReadExactlyAsync(end.AsMemory(), token);
        var diskEntries = BinaryPrimitives.ReadUInt16LittleEndian(end.AsSpan(8, 2));
        var entries = BinaryPrimitives.ReadUInt16LittleEndian(end.AsSpan(10, 2));
        var size = BinaryPrimitives.ReadUInt32LittleEndian(end.AsSpan(12, 4));
        var offset = BinaryPrimitives.ReadUInt32LittleEndian(end.AsSpan(16, 4));
        Require(BinaryPrimitives.ReadUInt32LittleEndian(end.AsSpan(0, 4)) == 0x06054b50 &&
            BinaryPrimitives.ReadUInt16LittleEndian(end.AsSpan(4, 2)) == 0 &&
            BinaryPrimitives.ReadUInt16LittleEndian(end.AsSpan(6, 2)) == 0 &&
            diskEntries == entries && entries is >= 2 and <= MaxFiles + 1 &&
            size is > 0 and <= MaxCentralBytes && (long)offset + size == length - 22 &&
            BinaryPrimitives.ReadUInt16LittleEndian(end.AsSpan(20, 2)) == 0, "Unsupported or oversized ZIP directory.");
        stream.Position = 0;
        return entries;
    }

    private static (List<OwnedFile> Files, Dictionary<string, string> Directories, long Total)
        ReadManifest(byte[] bytes, ExpectedWindowsPackage expected)
    {
        try
        {
            var offset = bytes.Length >= 3 && bytes[0] == 0xef && bytes[1] == 0xbb && bytes[2] == 0xbf ? 3 : 0;
            using var manifest = JsonDocument.Parse(bytes.AsMemory(offset), new JsonDocumentOptions { MaxDepth = 12 });
            var value = manifest.RootElement;
            ExactObject(value, ["schema", "product", "version", "source", "architecture", "packaged_policy_tests", "publication", "files"]);
            Require(String(value, "schema") == "heaven-desktop-candidate/v1" &&
                String(value, "product") == "HeavenBooksite" &&
                String(value, "version") == expected.Version.ToString(3) &&
                String(value, "source") == expected.SourceSha && String(value, "architecture") == "win-x64" &&
                String(value, "packaged_policy_tests") == "passed" && String(value, "publication") == "candidate-only",
                "Candidate manifest identity mismatch.");
            var rows = value.GetProperty("files");
            Require(rows.ValueKind == JsonValueKind.Array && rows.GetArrayLength() is > 0 and <= MaxFiles,
                "Invalid file inventory.");
            var occupied = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ManifestName };
            var directories = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var files = new List<OwnedFile>();
            long total = 0;
            foreach (var row in rows.EnumerateArray())
            {
                ExactObject(row, ["path", "bytes", "sha256"]);
                var path = String(row, "path");
                var parts = path.Split('/');
                Require(path.Length is > 0 and <= 220 && parts.Length <= 12 &&
                    parts.All(part => PathPart().IsMatch(part) && part != "." && part != ".." &&
                        !part.EndsWith('.') && !part.EndsWith(' ') && !DeviceName().IsMatch(part.Split('.')[0].TrimEnd(' '))),
                    "Unsafe Windows package path.");
                for (var i = 1; i < parts.Length; i++)
                {
                    var prefix = string.Join("/", parts.Take(i));
                    Require(!occupied.Contains(prefix), "File/directory ownership collision.");
                    if (directories.TryGetValue(prefix, out var prior))
                        Require(prefix == prior, "Case-aliased directory.");
                    else directories.Add(prefix, prefix);
                }
                Require(!directories.ContainsKey(path) && occupied.Add(path), "Duplicate or conflicting file ownership.");
                var length = row.GetProperty("bytes");
                Require(length.ValueKind == JsonValueKind.Number && length.TryGetInt64(out _) &&
                    length.GetInt64() >= 0 && length.GetInt64() <= MaxPayloadBytes - total, "Extracted byte budget exceeded.");
                var size = length.GetInt64();
                var digest = String(row, "sha256");
                Require(DigestSha().IsMatch(digest), "Invalid file digest.");
                total += size;
                files.Add(new OwnedFile(path, size, digest));
            }
            Require(files.Any(file => file.Path == ExecutableName && file.Size > 2), "Executable missing.");
            return (files, directories, total);
        }
        catch (JsonException) { throw new InvalidDataException("Invalid package manifest."); }
    }

    private static void ExactObject(JsonElement value, string[] fields)
    {
        Require(value.ValueKind == JsonValueKind.Object, "Invalid manifest object.");
        var remaining = new HashSet<string>(fields, StringComparer.Ordinal);
        foreach (var property in value.EnumerateObject())
            Require(remaining.Remove(property.Name), "Unknown or duplicate manifest field.");
        Require(remaining.Count == 0, "Missing manifest field.");
    }
    private static string String(JsonElement row, string field)
    {
        var value = row.GetProperty(field);
        Require(value.ValueKind == JsonValueKind.String, "Invalid manifest text.");
        return value.GetString()!;
    }

    private static string StagePath(string stage, string relative) =>
        Path.Combine(stage, relative.Replace('/', Path.DirectorySeparatorChar));

    private static void AssertPlainDirectory(string path)
    {
        for (var directory = new DirectoryInfo(path); directory is not null; directory = directory.Parent)
        {
            var attributes = File.GetAttributes(directory.FullName);
            Require((attributes & FileAttributes.Directory) != 0 && (attributes & FileAttributes.ReparsePoint) == 0,
                "Unsafe staging directory ancestry.");
        }
    }

    private static IEnumerable<(string Path, bool Directory)> WalkPlainTree(string root)
    {
        var pending = new Stack<string>();
        pending.Push(root);
        while (pending.TryPop(out var current))
        {
            AssertPlainDirectory(current);
            foreach (var item in Directory.EnumerateFileSystemEntries(current, "*", AllEntries))
            {
                var attributes = File.GetAttributes(item);
                Require((attributes & (FileAttributes.ReparsePoint | FileAttributes.Device)) == 0,
                    "Unexpected linked or device entry in stage.");
                var directory = (attributes & FileAttributes.Directory) != 0;
                yield return (item, directory);
                if (directory) pending.Push(item);
            }
        }
    }

    private static FileStream OpenRead(string path) => new(path, FileMode.Open, FileAccess.Read, FileShare.Read,
        65536, FileOptions.Asynchronous | FileOptions.SequentialScan);

    private static async Task VerifyStageAsync(string stage, IEnumerable<OwnedFile> files,
        IEnumerable<string> directories, CancellationToken token)
    {
        var remainingFiles = files.ToDictionary(file => file.Path, StringComparer.Ordinal);
        var remainingDirectories = new HashSet<string>(directories, StringComparer.Ordinal);
        foreach (var item in WalkPlainTree(stage))
        {
            token.ThrowIfCancellationRequested();
            var relative = Path.GetRelativePath(stage, item.Path).Replace(Path.DirectorySeparatorChar, '/');
            if (item.Directory)
                Require(remainingDirectories.Remove(relative), "Unexpected staged directory.");
            else
            {
                Require(remainingFiles.Remove(relative, out var file), "Unexpected staged file.");
                await using var input = OpenRead(item.Path);
                Require(input.Length == file!.Size && await HashExactAsync(input, file.Size, null, token) == file.Sha256,
                    "Staged file identity mismatch.");
            }
        }
        Require(remainingFiles.Count == 0 && remainingDirectories.Count == 0, "Incomplete staged inventory.");
    }

    private static async Task<string> HashExactAsync(Stream input, long size, Stream? output, CancellationToken token)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = new byte[65536];
        long total = 0;
        while (true)
        {
            var read = await input.ReadAsync(buffer.AsMemory(), token);
            if (read == 0) break;
            Require(read <= size - total, "Package stream exceeded declared length.");
            total += read;
            hash.AppendData(buffer, 0, read);
            if (output is not null) await output.WriteAsync(buffer.AsMemory(0, read), token);
        }
        Require(total == size, "Package stream length mismatch.");
        return Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
    }
}
