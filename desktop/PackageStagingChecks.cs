using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Heaven.Desktop;

internal static class PackageStagingChecks
{
    private const string Source = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    private static readonly Version Version = new(0, 2, 0);
    private static readonly byte[] Executable = Encoding.ASCII.GetBytes("MZ synthetic payload; never execute");
    private static readonly byte[] Data = Encoding.UTF8.GetBytes("synthetic only");
    private sealed record Member(string Name, byte[] Bytes, int Attributes = 0);

    private static string Digest(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    private static ExpectedWindowsPackage Identity(byte[] archive) => new(Version, Source, archive.LongLength, Digest(archive));

    private static byte[] Package(Member[] payload, Member[]? declared = null, string version = "0.2.0",
        string source = Source, bool wrongHash = false, bool wrongSize = false, bool bom = false)
    {
        var inventory = declared ?? payload;
        var manifest = JsonSerializer.SerializeToUtf8Bytes(new {
            schema = "heaven-desktop-candidate/v1", product = "HeavenBooksite", version, source,
            architecture = "win-x64", packaged_policy_tests = "passed", publication = "candidate-only",
            files = inventory.Select((entry, index) => new {
                path = entry.Name, bytes = entry.Bytes.LongLength + (wrongSize && index == inventory.Length - 1 ? 1 : 0),
                sha256 = wrongHash && index == inventory.Length - 1 ? new string('f', 64) : Digest(entry.Bytes)
            }).ToArray()
        });
        if (bom) manifest = new byte[] { 0xef, 0xbb, 0xbf }.Concat(manifest).ToArray();
        using var memory = new MemoryStream();
        using (var zip = new ZipArchive(memory, ZipArchiveMode.Create, leaveOpen: true))
        {
            void Add(Member member)
            {
                var entry = zip.CreateEntry(member.Name, CompressionLevel.Fastest);
                entry.ExternalAttributes = member.Attributes;
                using var stream = entry.Open();
                stream.Write(member.Bytes);
            }
            Add(new Member("candidate-manifest.json", manifest));
            foreach (var member in payload) Add(member);
        }
        return memory.ToArray();
    }

    private static void Require(bool condition, string label)
    {
        if (!condition) throw new Exception("Package staging fixture: " + label);
    }

    // Existing CI invokes the exact candidate executable on its actual ZIP.
    // This is a disposable integrity/staging check, never an installation.
    public static async Task VerifyCandidateAsync(string archivePath, string versionText,
        string source, string digest, string sizeText)
    {
        if (!System.Version.TryParse(versionText, out var version) || version.Build < 0 ||
            version.Revision != -1 || version.ToString(3) != versionText ||
            !long.TryParse(sizeText, System.Globalization.NumberStyles.None,
                System.Globalization.CultureInfo.InvariantCulture, out var size))
            throw new InvalidDataException("Invalid candidate identity.");
        var root = Path.Combine(Path.GetTempPath(), "booksite-package-self-test-" + Guid.NewGuid().ToString("N"));
        if (Directory.Exists(root) || File.Exists(root)) throw new IOException("Fixture root already exists.");
        Directory.CreateDirectory(root);
        try
        {
            await using var input = new FileStream(archivePath, FileMode.Open, FileAccess.Read, FileShare.Read,
                65536, FileOptions.Asynchronous | FileOptions.SequentialScan);
            var result = await WindowsPackageStaging.StageAsync(input,
                new ExpectedWindowsPackage(version, source, size, digest), root, default);
            Require(Path.GetDirectoryName(result.DirectoryPath) == root &&
                result.Version == version && result.SourceSha == source &&
                result.ArchiveSha256 == digest && result.FileCount > 0, "actual candidate identity");
            // StageAsync has already checked the complete owned tree. No staged
            // executable is ever invoked by this verification-only entry point.
            Directory.Delete(result.DirectoryPath, recursive: true);
            Require(!Directory.EnumerateFileSystemEntries(root).Any(), "actual candidate cleanup");
        }
        finally
        {
            // If staging reports unknown cleanup, retain evidence instead of
            // recursively deleting an unverified tree.
            if (!Directory.EnumerateFileSystemEntries(root).Any()) Directory.Delete(root);
        }
    }

    public static async Task RunAsync()
    {
        // A private, disposable fixture root. No actual installation, user profile,
        // network service or executable invocation participates in these tests.
        var root = Path.Combine(Path.GetTempPath(), "booksite-stage-fixture-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var foreign = Path.Combine(root, "unrelated.txt");
        File.WriteAllText(foreign, "preserve");
        var payload = new[] { new Member("HeavenBooksite.exe", Executable), new Member("assets/data.txt", Data) };
        try
        {
            foreach (var bom in new[] { false, true })
            {
                var archive = Package(payload, bom: bom);
                using var input = new MemoryStream(archive, writable: false);
                var result = await WindowsPackageStaging.StageAsync(input, Identity(archive), root, default);
                Require(result.Version == Version && result.SourceSha == Source &&
                    result.ArchiveSha256 == Digest(archive) && result.FileCount == 2 &&
                    result.PayloadBytes == Executable.Length + Data.Length, "staged identity");
                Require(Path.GetDirectoryName(result.DirectoryPath) == root &&
                    result.DirectoryPath != root, "owned isolated stage");
                Require(File.ReadAllBytes(Path.Combine(result.DirectoryPath, "HeavenBooksite.exe")).SequenceEqual(Executable) &&
                    File.ReadAllBytes(Path.Combine(result.DirectoryPath, "assets", "data.txt")).SequenceEqual(Data) &&
                    File.Exists(Path.Combine(result.DirectoryPath, "candidate-manifest.json")), "exact staged files");
                Directory.Delete(result.DirectoryPath, recursive: true);
            }

            async Task Reject(byte[] bytes, string label, ExpectedWindowsPackage? expectation = null)
            {
                var before = Directory.GetFileSystemEntries(root).Order().ToArray();
                using var input = new MemoryStream(bytes, writable: false);
                try
                {
                    await WindowsPackageStaging.StageAsync(input, expectation ?? Identity(bytes), root, default);
                    throw new Exception("accepted invalid package: " + label);
                }
                catch (InvalidDataException) { }
                Require(Directory.GetFileSystemEntries(root).Order().SequenceEqual(before) &&
                    File.ReadAllText(foreign) == "preserve", "failure leaves no stage or foreign changes: " + label);
            }

            var valid = Package(payload);
            await Reject(valid, "wrong archive digest", Identity(valid) with { ArchiveSha256 = new string('b', 64) });
            await Reject(valid, "wrong archive size", Identity(valid) with { ArchiveBytes = valid.Length + 1 });
            await Reject(Package(payload, version: "0.3.0"), "wrong version");
            await Reject(Package(payload, source: new string('b', 40)), "wrong source");
            await Reject(Package(payload, wrongSize: true), "wrong file size");
            // Hash failure after the first file is written exercises stage cleanup.
            await Reject(Package(payload, wrongHash: true), "late file hash failure");
            await Reject(Package(payload, declared: payload[..1]), "extra ZIP member");
            await Reject(Package(payload[..1], declared: payload), "missing ZIP member");
            await Reject(Package([new Member("HeavenBooksite.exe", Encoding.ASCII.GetBytes("not an executable"))]), "bad header");
            await Reject(Package([payload[1]]), "missing executable");
            await Reject(Package([payload[0], payload[0]]), "duplicate ZIP member");
            foreach (var name in new[] { "../escape.txt", "/absolute.txt", @"C:\escape.txt",
                @"assets\other.txt", "assets/../other.txt", "assets/CON.txt", "assets/PRN .txt",
                "assets/LPT9", "assets/space. ", "assets/trailing.", "assets//empty.txt",
                "assets/file:stream", "candidate-manifest.json/x.txt", "CANDIDATE-MANIFEST.JSON" })
                await Reject(Package([payload[0], new Member(name, Data)]), "unsafe path " + name);
            await Reject(Package([payload[0], new Member("assets/one.txt", Data),
                new Member("ASSETS/ONE.txt", Data)]), "case-aliased file");
            await Reject(Package([payload[0], new Member("assets/one.txt", Data),
                new Member("ASSETS/two.txt", Data)]), "case-aliased directory");
            await Reject(Package([payload[0], new Member("assets", Data), new Member("assets/one.txt", Data)]), "file ancestor");
            await Reject(Package([payload[0], new Member("assets/one.txt", Data), new Member("assets", Data)]), "file descendant");
            await Reject(Package([payload[0], new Member("linked.txt", Data, unchecked((int)0xA0000000))]), "Unix symlink");
            await Reject(Package([payload[0], new Member("linked.txt", Data, (int)FileAttributes.ReparsePoint)]), "Windows reparse entry");
            await Reject(Package([payload[0], new Member("directory", Data, (int)FileAttributes.Directory)]), "directory entry");
            var tooMany = new[] { payload[0] }.Concat(Enumerable.Range(0, 1024)
                .Select(i => new Member("files/" + i + ".txt", Data))).ToArray();
            await Reject(Package(tooMany), "entry count");
            await Reject(valid[..^1], "truncated archive");
            using var cancelled = new CancellationTokenSource();
            cancelled.Cancel();
            using var stopped = new MemoryStream(valid, writable: false);
            try
            {
                await WindowsPackageStaging.StageAsync(stopped, Identity(valid), root, cancelled.Token);
                throw new Exception("cancelled staging continued");
            }
            catch (OperationCanceledException) { }
            Require(Directory.GetFileSystemEntries(root).SequenceEqual(new[] { foreign }) &&
                File.ReadAllText(foreign) == "preserve", "only owned staging removed");
        }
        finally { Directory.Delete(root, recursive: true); }
    }
}
