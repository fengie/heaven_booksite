using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;

namespace Heaven.Desktop;

// Local selection is a same-user integrity record, not a portable publisher
// credential. Only the explicit signed preparation path installs a real version.
internal sealed record InstalledWindowsVersion(string Version, string SourceSha,
    string ArchiveSha256, string ManifestSha256);
internal sealed record WindowsInstallSelection(long Generation, InstalledWindowsVersion Current,
    InstalledWindowsVersion? Previous);

internal static class WindowsInstallTransaction
{
    private const string Schema = "heaven-booksite/install-selection/v1";
    private const string ExecutableName = "HeavenBooksite.exe";
    private const string SelectionName = "selection.json";
    private const int MaxSelectionBytes = 4096;
    private static readonly JsonSerializerOptions JsonOptions = new() {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidDataException(message);
    }

    private static bool Hex(string? value, int length) => value is not null &&
        value.Length == length && value.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');

    private static Version ParseVersion(string value)
    {
        if (!Version.TryParse(value, out var version) || version.Build < 0 ||
            version.Revision != -1 || version.ToString(3) != value ||
            version.Major > 999999999 || version.Minor > 999999999 || version.Build > 999999999)
            throw new InvalidDataException("Invalid selected version.");
        return version;
    }

    private static void Validate(InstalledWindowsVersion version)
    {
        ParseVersion(version.Version);
        Require(Hex(version.SourceSha, 40) && Hex(version.ArchiveSha256, 64) && Hex(version.ManifestSha256, 64),
            "Invalid selected payload identity.");
    }

    private static string VersionPath(string root, InstalledWindowsVersion version)
    {
        Validate(version);
        return Path.Combine(root, "versions", "v" + version.Version + "-" + version.ArchiveSha256);
    }

    // Deliberately distinct from Heaven/HeavenBooksite, which owns browser
    // profiles and origin settings. Only an explicit install creates this root.
    internal static string LocalRoot(bool create)
    {
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        Require(!string.IsNullOrWhiteSpace(local) && Path.IsPathFullyQualified(local), "Local installation root unavailable.");
        AssertPlainDirectory(local);
        var heaven = Path.Combine(local, "Heaven");
        var root = Path.Combine(heaven, "HeavenBooksiteDesktop");
        if (create)
        {
            EnsureChildDirectory(heaven);
            EnsureChildDirectory(root);
        }
        AssertPlainDirectory(root);
        return root;
    }

    private static bool Exists(string path)
    {
        try { _ = File.GetAttributes(path); return true; }
        catch (FileNotFoundException) { return false; }
        catch (DirectoryNotFoundException) { return false; }
    }

    private static void AssertPlainDirectory(string directory)
    {
        Require(Path.IsPathFullyQualified(directory), "Absolute local directory required.");
        var root = Path.GetPathRoot(directory);
        Require(root is { Length: 3 } && root[1] == ':' && new DriveInfo(root).DriveType == DriveType.Fixed,
            "Fixed local volume required.");
        for (var item = new DirectoryInfo(directory); item is not null; item = item.Parent)
        {
            var attributes = File.GetAttributes(item.FullName);
            Require((attributes & FileAttributes.Directory) != 0 &&
                (attributes & (FileAttributes.ReparsePoint | FileAttributes.Device)) == 0,
                "Unsafe installation directory.");
        }
    }

    private static void AssertPlainFile(string path)
    {
        Require((File.GetAttributes(path) &
            (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)) == 0,
            "Unsafe installation file.");
    }

    private static void EnsureChildDirectory(string path)
    {
        AssertPlainDirectory(Path.GetDirectoryName(path)!);
        if (!Exists(path)) Directory.CreateDirectory(path);
        AssertPlainDirectory(path);
    }

    private static FileStream AcquireLock(string root)
    {
        AssertPlainDirectory(root);
        var path = Path.Combine(root, "selection.lock");
        if (Exists(path)) AssertPlainFile(path);
        var held = new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        try
        {
            AssertPlainFile(path);
            Require(held.Length == 0, "Unexpected selection lock contents.");
            return held;
        }
        catch { held.Dispose(); throw; }
    }

    // The stage must be under this exact root's newly allocated preparation
    // workspace. No cross-volume copy, caller-supplied destination or arbitrary
    // source path is allowed. Directory.Move never replaces an existing version.
    private static void CheckStageLocation(string root, string stage)
    {
        var full = Path.GetFullPath(stage);
        var workspace = Path.GetDirectoryName(full)!;
        var stageName = Path.GetFileName(full);
        var workName = Path.GetFileName(workspace);
        Require(full == stage &&
            string.Equals(Path.GetDirectoryName(workspace), root, StringComparison.OrdinalIgnoreCase) &&
            stageName.StartsWith("stage-", StringComparison.Ordinal) && Hex(stageName[6..], 32) &&
            workName.StartsWith("booksite-prepare-", StringComparison.Ordinal) && Hex(workName[17..], 32),
            "Stage is outside the owned installation workspace.");
        AssertPlainDirectory(full);
    }

    internal static async Task<WindowsInstallSelection> PublishAsync(string root, StagedWindowsPackage staged,
        Func<string, CancellationToken, Task> health, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        root = Path.GetFullPath(root);
        using var held = AcquireLock(root);
        CheckStageLocation(root, staged.DirectoryPath);
        var version = new InstalledWindowsVersion(staged.Version.ToString(3), staged.SourceSha,
            staged.ArchiveSha256, staged.ManifestSha256);
        Validate(version);
        await WindowsPackageStaging.VerifyInstalledAsync(staged.DirectoryPath, ParseVersion(version.Version),
            version.SourceSha, version.ManifestSha256, token);
        var before = ReadSelection(root);
        if (before is not null)
        {
            await VerifyVersionAsync(root, before.Current, token);
            if (before.Current == version) return before; // identical retry
            Require(ParseVersion(version.Version) > ParseVersion(before.Current.Version),
                "Only a newer release may replace the current selection; use explicit rollback.");
            Require(before.Previous is null || before.Previous.Version != version.Version || before.Previous == version,
                "Retained version has another identity.");
        }
        var versions = Path.Combine(root, "versions");
        EnsureChildDirectory(versions);
        var destination = VersionPath(root, version);
        if (!Exists(destination))
        {
            token.ThrowIfCancellationRequested();
            CheckStageLocation(root, staged.DirectoryPath);
            AssertPlainDirectory(versions);
            Directory.Move(staged.DirectoryPath, destination);
        }
        // Recheck exact bytes even on an interrupted previous promotion. A
        // foreign or corrupted existing directory is held, never overwritten.
        var exe = await VerifyVersionAsync(root, version, token);
        await health(exe, token);
        await VerifyVersionAsync(root, version, token);
        var next = new WindowsInstallSelection(NextGeneration(before), version, before?.Current);
        PublishSelection(root, before, next, token);
        return next;
    }

    internal static async Task<WindowsInstallSelection> RollbackAsync(string root,
        Func<string, CancellationToken, Task> health, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        root = Path.GetFullPath(root);
        using var held = AcquireLock(root);
        var before = ReadSelection(root) ?? throw new InvalidDataException("No installed version.");
        var previous = before.Previous ?? throw new InvalidDataException("No retained rollback version.");
        // The current payload may be damaged. Preserve it, but require the
        // complete retained rollback identity and health before switching.
        var exe = await VerifyVersionAsync(root, previous, token);
        await health(exe, token);
        await VerifyVersionAsync(root, previous, token);
        var next = new WindowsInstallSelection(NextGeneration(before), previous, before.Current);
        PublishSelection(root, before, next, token);
        return next;
    }

    internal static async Task<string> ResolveCurrentAsync(string root, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        root = Path.GetFullPath(root);
        using var held = AcquireLock(root);
        var selection = ReadSelection(root) ?? throw new InvalidDataException("No installed version.");
        return await VerifyVersionAsync(root, selection.Current, token);
    }

    private static async Task<string> VerifyVersionAsync(string root, InstalledWindowsVersion identity, CancellationToken token)
    {
        var directory = VersionPath(root, identity);
        AssertPlainDirectory(directory);
        await WindowsPackageStaging.VerifyInstalledAsync(directory, ParseVersion(identity.Version),
            identity.SourceSha, identity.ManifestSha256, token);
        return Path.Combine(directory, ExecutableName);
    }

    private static long NextGeneration(WindowsInstallSelection? before)
    {
        Require(before is null || before.Generation < long.MaxValue, "Selection generation exhausted.");
        return before is null ? 1 : before.Generation + 1;
    }

    private static void ExactObject(JsonElement value, params string[] keys)
    {
        Require(value.ValueKind == JsonValueKind.Object, "Invalid selection record.");
        var fields = new HashSet<string>(keys, StringComparer.Ordinal);
        foreach (var property in value.EnumerateObject())
            Require(fields.Remove(property.Name), "Unknown or duplicate selection field.");
        Require(fields.Count == 0, "Incomplete selection record.");
    }

    private static string Text(JsonElement value, string name)
    {
        var item = value.GetProperty(name);
        Require(item.ValueKind == JsonValueKind.String, "Invalid selection text.");
        return item.GetString()!;
    }

    private static InstalledWindowsVersion ReadIdentity(JsonElement value)
    {
        ExactObject(value, "version", "sourceSha", "archiveSha256", "manifestSha256");
        var identity = new InstalledWindowsVersion(Text(value, "version"), Text(value, "sourceSha"),
            Text(value, "archiveSha256"), Text(value, "manifestSha256"));
        Validate(identity);
        return identity;
    }

    private static WindowsInstallSelection? ReadSelection(string root)
    {
        AssertPlainDirectory(root);
        var path = Path.Combine(root, SelectionName);
        if (!Exists(path)) return null;
        AssertPlainFile(path);
        using var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        Require(input.Length is > 0 and <= MaxSelectionBytes, "Invalid selection length.");
        var bytes = new byte[(int)input.Length];
        input.ReadExactly(bytes);
        Require(input.ReadByte() == -1, "Selection length changed.");
        try
        {
            using var document = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 8 });
            var row = document.RootElement;
            ExactObject(row, "schema", "generation", "current", "previous");
            Require(Text(row, "schema") == Schema, "Unknown selection schema.");
            var generation = row.GetProperty("generation");
            Require(generation.ValueKind == JsonValueKind.Number && generation.TryGetInt64(out _) &&
                generation.GetInt64() > 0, "Invalid selection generation.");
            var current = ReadIdentity(row.GetProperty("current"));
            var prior = row.GetProperty("previous");
            var previous = prior.ValueKind == JsonValueKind.Null ? null : ReadIdentity(prior);
            Require(previous is null || previous.Version != current.Version, "Aliased previous selection.");
            return new WindowsInstallSelection(generation.GetInt64(), current, previous);
        }
        catch (JsonException) { throw new InvalidDataException("Malformed selection record."); }
    }

    private static void PublishSelection(string root, WindowsInstallSelection? before, WindowsInstallSelection next,
        CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        Require(ReadSelection(root) == before, "Selection changed before publication.");
        var path = Path.Combine(root, SelectionName);
        var temp = Path.Combine(root, "selection-" + Guid.NewGuid().ToString("N") + ".tmp");
        var bytes = JsonSerializer.SerializeToUtf8Bytes(new {
            schema = Schema, generation = next.Generation, current = next.Current, previous = next.Previous
        }, JsonOptions);
        Require(bytes.Length <= MaxSelectionBytes, "Selection exceeds size budget.");
        bool owned = false;
        try
        {
            AssertPlainDirectory(root);
            using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                owned = true;
                output.Write(bytes);
                output.Flush(flushToDisk: true);
            }
            token.ThrowIfCancellationRequested();
            Require(ReadSelection(root) == before, "Selection moved before atomic handoff.");
            // Both versions are already complete; the one small record is the
            // commit point. Process interruption leaves old or new selection.
            // No claim of storage-controller power-loss durability is made.
            if (before is null) File.Move(temp, path);
            else File.Replace(temp, path, null);
            Require(ReadSelection(root) == next, "Selection readback requires reconciliation.");
        }
        finally
        {
            // Unknown/partial residual files are preserved; only the exact
            // complete temporary record created here is eligible for cleanup.
            if (owned && Exists(temp))
            {
                AssertPlainDirectory(root);
                AssertPlainFile(temp);
                using var input = new FileStream(temp, FileMode.Open, FileAccess.Read, FileShare.Read);
                var equal = input.Length == bytes.Length &&
                    SHA256.HashData(input).SequenceEqual(SHA256.HashData(bytes));
                input.Dispose();
                if (equal) File.Delete(temp);
            }
        }
    }

    // A signed installed package must pass its headless policy self-test
    // before selection. Do not pass verifier credentials or injection hooks
    // (DOTNET_*, GH_*, etc.) to the child.
    internal static ProcessStartInfo InstalledStartInfo(string exe, bool selfTest)
    {
        var start = new ProcessStartInfo(exe) {
            UseShellExecute = false, CreateNoWindow = true,
            WorkingDirectory = Path.GetDirectoryName(exe)!
        };
        if (selfTest) start.ArgumentList.Add("--self-test");
        start.Environment.Clear();
        foreach (var key in new[] { "SystemRoot", "WINDIR", "SystemDrive", "TEMP", "TMP",
            "LOCALAPPDATA", "APPDATA", "USERPROFILE", "ProgramFiles", "ProgramFiles(x86)",
            "ProgramData", "PROCESSOR_ARCHITECTURE", "COMPUTERNAME" })
        {
            var value = Environment.GetEnvironmentVariable(key);
            if (value is not null) start.Environment[key] = value;
        }
        start.Environment["PATH"] = Environment.SystemDirectory;
        return start;
    }

    internal static async Task CheckInstalledHealthAsync(string exe, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        using var process = Process.Start(InstalledStartInfo(exe, true)) ??
            throw new IOException("Installed self-test did not start.");
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(60));
        try
        {
            await process.WaitForExitAsync(deadline.Token);
            Require(process.ExitCode == 0, "Installed self-test failed.");
        }
        catch
        {
            try
            {
                if (!process.HasExited) process.Kill(entireProcessTree: true);
                using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                await process.WaitForExitAsync(cleanup.Token);
            }
            catch { throw new IOException("Installed self-test exit requires reconciliation."); }
            throw;
        }
    }

    internal static async Task LaunchCurrentAsync(string root, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        root = Path.GetFullPath(root);
        using var held = AcquireLock(root);
        var selection = ReadSelection(root) ?? throw new InvalidDataException("No installed version.");
        var exe = await VerifyVersionAsync(root, selection.Current, token);
        token.ThrowIfCancellationRequested();
        using var process = Process.Start(InstalledStartInfo(exe, false)) ??
            throw new IOException("Selected application did not start.");
        // Explicit user launch only; do not close or replace existing windows.
    }
}
