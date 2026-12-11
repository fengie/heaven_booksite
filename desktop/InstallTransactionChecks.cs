using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Heaven.Desktop;

internal static class InstallTransactionChecks
{
    private const string Source = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    private static string Digest(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    private static void Require(bool value, string label)
    {
        if (!value) throw new Exception("Install transaction fixture: " + label);
    }

    private static async Task<StagedWindowsPackage> StageAsync(string root, string version, string content)
    {
        var executable = Encoding.ASCII.GetBytes("MZ fixture; never execute: " + content);
        var companion = Encoding.UTF8.GetBytes("synthetic companion: " + content);
        var manifest = JsonSerializer.SerializeToUtf8Bytes(new {
            schema = "heaven-desktop-candidate/v1", product = "HeavenBooksite", version,
            source = Source, architecture = "win-x64", packaged_policy_tests = "passed", publication = "candidate-only",
            files = new[] {
                new { path = "HeavenBooksite.exe", bytes = executable.Length, sha256 = Digest(executable) },
                new { path = "assets/data.txt", bytes = companion.Length, sha256 = Digest(companion) }
            }
        });
        using var bytes = new MemoryStream();
        using (var zip = new ZipArchive(bytes, ZipArchiveMode.Create, leaveOpen: true))
        {
            foreach (var (name, payload) in new[] {
                ("candidate-manifest.json", manifest), ("HeavenBooksite.exe", executable), ("assets/data.txt", companion)
            })
            {
                var entry = zip.CreateEntry(name);
                entry.ExternalAttributes = 0;
                // Stable timestamps make an identical retry use identical archive bytes.
                entry.LastWriteTime = new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);
                using var output = entry.Open();
                output.Write(payload);
            }
        }
        var archive = bytes.ToArray();
        var workspace = Path.Combine(root, "booksite-prepare-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(workspace);
        return await WindowsPackageStaging.StageAsync(bytes,
            new ExpectedWindowsPackage(Version.Parse(version), Source, archive.LongLength, Digest(archive)), workspace, default);
    }

    // Use the actual published signed release and installed self-test in the
    // existing native CI job. Never create the real LocalAppData install root.
    internal static async Task VerifyRetainedInstallationAsync(string trustedGh, Version version,
        ReleaseVerificationPin pin, Action<WindowsInstallStage>? report = null)
    {
        report?.Invoke(WindowsInstallStage.Workspace);
        var root = Path.Combine(Path.GetTempPath(), "booksite-retained-install-" + Guid.NewGuid().ToString("N"));
        if (File.Exists(root) || Directory.Exists(root)) throw new IOException("Fixture root already exists.");
        Directory.CreateDirectory(root);
        var selection = await WindowsUpdatePreparation.InstallIntoAsync(trustedGh, version, pin, root, default, report);
        report?.Invoke(WindowsInstallStage.Readback);
        Require(selection.Generation == 1 && selection.Current.Version == version.ToString(3) &&
            selection.Current.SourceSha == pin.SourceSha && selection.Current.ArchiveSha256 == pin.ArchiveSha256 &&
            selection.Previous is null, "actual signed installation selection");
        var exe = await WindowsInstallTransaction.ResolveCurrentAsync(root, default);
        Require(Path.GetFileName(exe) == "HeavenBooksite.exe" &&
            Path.GetDirectoryName(Path.GetDirectoryName(exe)) == Path.Combine(root, "versions"),
            "actual installed executable readback");
        // Only the verified disposable fixture layout may be removed here.
        // Leave unexpected contents as failure evidence on the disposable runner.
        var expected = new[] { "selection.json", "selection.lock", "versions" };
        Require(Directory.GetFileSystemEntries(root).Select(Path.GetFileName).Order(StringComparer.Ordinal)
            .SequenceEqual(expected), "actual preparation cleanup");
        Require(Directory.GetFileSystemEntries(Path.Combine(root, "versions")).SequenceEqual(
            new[] { Path.GetDirectoryName(exe)! }), "one exact installed version");
        Directory.Delete(root, recursive: true);
    }

    public static async Task RunAsync()
    {
        // This suite uses actual native filesystem transactions, but only fake
        // executable bytes and a test-only health delegate. No UI or process launch.
        var fixture = Path.Combine(Path.GetTempPath(), "booksite-install-fixture-" + Guid.NewGuid().ToString("N"));
        var root = Path.Combine(fixture, "install");
        Directory.CreateDirectory(root);
        var profile = Path.Combine(fixture, "profile");
        Directory.CreateDirectory(profile);
        var userData = Path.Combine(profile, "origin.txt");
        File.WriteAllText(userData, "keep user data");
        var foreign = Path.Combine(root, "unrelated.txt");
        File.WriteAllText(foreign, "keep unrelated file");
        var pointer = Path.Combine(root, "selection.json");
        var healthCalls = 0;
        Task Health(string executable, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            healthCalls++;
            Require(Path.GetFileName(executable) == "HeavenBooksite.exe" && File.Exists(executable), "health target exists");
            Require(Path.GetDirectoryName(Path.GetDirectoryName(executable)) == Path.Combine(root, "versions"),
                "health observes installed version, not stage");
            return Task.CompletedTask;
        }
        async Task Denied(Func<Task> operation, string label)
        {
            try { await operation(); throw new Exception("accepted invalid transaction: " + label); }
            catch (InvalidDataException) { }
            catch (IOException) { }
        }
        try
        {
            var first = await StageAsync(root, "0.2.0", "first");
            var initial = await WindowsInstallTransaction.PublishAsync(root, first, Health, default);
            Require(initial.Generation == 1 && initial.Current.Version == "0.2.0" &&
                initial.Current.ManifestSha256 == first.ManifestSha256 && initial.Previous is null &&
                healthCalls == 1 && !Directory.Exists(first.DirectoryPath), "first install");
            var firstExe = await WindowsInstallTransaction.ResolveCurrentAsync(root, default);
            var start = WindowsInstallTransaction.InstalledStartInfo(firstExe, true);
            Require(start.FileName == firstExe && start.CreateNoWindow && !start.UseShellExecute &&
                start.ArgumentList.SequenceEqual(new[] { "--self-test" }) &&
                !start.Environment.Keys.Any(key => key.StartsWith("GH_", StringComparison.OrdinalIgnoreCase) ||
                    key.StartsWith("GITHUB_", StringComparison.OrdinalIgnoreCase) ||
                    key.StartsWith("DOTNET_", StringComparison.OrdinalIgnoreCase)),
                "installed self-test process has no verifier credentials or injection hooks");
            var firstBytes = File.ReadAllBytes(firstExe);
            var firstPointer = File.ReadAllBytes(pointer);

            var retry = await StageAsync(root, "0.2.0", "first");
            Require(retry.ArchiveSha256 == first.ArchiveSha256, "same package fixture identity");
            Require(await WindowsInstallTransaction.PublishAsync(root, retry, Health, default) == initial &&
                healthCalls == 1 && File.ReadAllBytes(pointer).SequenceEqual(firstPointer),
                "idempotent retry does not advance selection");
            Require(Directory.Exists(retry.DirectoryPath), "retry stage still owned by preparation");

            var conflict = await StageAsync(root, "0.2.0", "different");
            await Denied(() => WindowsInstallTransaction.PublishAsync(root, conflict, Health, default),
                "same-version replacement");
            Require(healthCalls == 1 && File.ReadAllBytes(pointer).SequenceEqual(firstPointer), "same version unchanged");

            var badStage = await StageAsync(root, "0.3.0", "tampered stage");
            File.WriteAllText(Path.Combine(badStage.DirectoryPath, "unexpected.txt"), "extra");
            await Denied(() => WindowsInstallTransaction.PublishAsync(root, badStage, Health, default), "unexpected staged file");
            Require(healthCalls == 1 && File.ReadAllBytes(pointer).SequenceEqual(firstPointer), "bad stage not published");

            var second = await StageAsync(root, "0.3.0", "second");
            await Denied(() => WindowsInstallTransaction.PublishAsync(root, second,
                (_, _) => throw new IOException("synthetic installed health failure"), default), "failed installed self-test");
            Require(File.ReadAllBytes(pointer).SequenceEqual(firstPointer) &&
                (await WindowsInstallTransaction.ResolveCurrentAsync(root, default)) == firstExe &&
                File.ReadAllBytes(firstExe).SequenceEqual(firstBytes), "failure preserves first selection");
            // An interrupted/failed health transaction can leave a complete
            // unselected version. A new identical retry verifies/reuses it.
            var residue = Path.Combine(root, "selection-interrupted.tmp");
            File.WriteAllText(residue, "unknown interruption evidence");
            var secondRetry = await StageAsync(root, "0.3.0", "second");
            var upgraded = await WindowsInstallTransaction.PublishAsync(root, secondRetry, Health, default);
            var secondExe = await WindowsInstallTransaction.ResolveCurrentAsync(root, default);
            Require(upgraded.Generation == 2 && upgraded.Current.Version == "0.3.0" &&
                upgraded.Previous == initial.Current && secondExe != firstExe &&
                File.ReadAllBytes(firstExe).SequenceEqual(firstBytes), "atomic update retains prior version");
            Require(Directory.GetDirectories(Path.Combine(root, "versions")).Length == 2, "no duplicate installed version");

            var older = await StageAsync(root, "0.1.0", "downgrade");
            await Denied(() => WindowsInstallTransaction.PublishAsync(root, older, Health, default), "implicit downgrade");
            var changed = Path.Combine(Path.GetDirectoryName(secondExe)!, "unexpected.txt");
            File.WriteAllText(changed, "preserve suspicious entry");
            await Denied(() => WindowsInstallTransaction.ResolveCurrentAsync(root, default), "unexpected installed file");

            // A corrupt selected version does not prevent explicitly reverting
            // to a fully checked retained predecessor; do not delete the bad one.
            var rolledBack = await WindowsInstallTransaction.RollbackAsync(root, Health, default);
            Require(rolledBack.Generation == 3 && rolledBack.Current == initial.Current &&
                rolledBack.Previous == upgraded.Current && File.Exists(changed) &&
                await WindowsInstallTransaction.ResolveCurrentAsync(root, default) == firstExe, "verified rollback");
            var rolledBackPointer = File.ReadAllBytes(pointer);
            await Denied(() => WindowsInstallTransaction.RollbackAsync(root, Health, default), "corrupt rollback target");
            Require(File.ReadAllBytes(pointer).SequenceEqual(rolledBackPointer), "refused rollback does not switch");
            File.Delete(changed);

            using (var busy = new FileStream(Path.Combine(root, "selection.lock"), FileMode.Open,
                FileAccess.ReadWrite, FileShare.None))
                await Denied(() => WindowsInstallTransaction.RollbackAsync(root, Health, default), "active writer lock");
            Require(File.ReadAllBytes(pointer).SequenceEqual(rolledBackPointer), "locked pointer unchanged");

            // Malformed local state is never treated as a missing first install.
            File.WriteAllText(pointer, "{\"schema\":\"wrong\"}");
            await Denied(() => WindowsInstallTransaction.ResolveCurrentAsync(root, default), "malformed selection");
            await Denied(() => WindowsInstallTransaction.PublishAsync(root, conflict, Health, default), "malformed selection update");
            Require(File.ReadAllText(pointer) == "{\"schema\":\"wrong\"}", "malformed state retained");
            File.WriteAllBytes(pointer, rolledBackPointer);

            var forward = await WindowsInstallTransaction.RollbackAsync(root, Health, default);
            Require(forward.Generation == 4 && forward.Current == upgraded.Current &&
                await WindowsInstallTransaction.ResolveCurrentAsync(root, default) == secondExe, "explicit verified reversal");
            Require(File.ReadAllText(userData) == "keep user data" && File.ReadAllText(foreign) == "keep unrelated file" &&
                File.ReadAllText(residue) == "unknown interruption evidence", "foreign data and interrupted evidence preserved");
        }
        finally { Directory.Delete(fixture, recursive: true); }
    }
}
