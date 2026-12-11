using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Heaven.Desktop;

// A disposable verification receipt, not an activation token. Neither the
// normal GUI nor the staged package can select a verifier or start an install.
internal sealed record PreparedWindowsUpdate(Version Version, string SourceSha, string ArchiveSha256,
    bool Immutable, long PayloadBytes, int FileCount);

// An optional externally selected identity prevents a known retained release
// from silently moving before an explicit verification transaction.
internal sealed record ReleaseVerificationPin(string SourceSha, string ArchiveSha256);

// Stable CLI exit codes. No provider response, local path or credential is
// needed to report which part of the installation failed.
internal enum WindowsInstallStage
{
    Verifier = 10,
    ReleaseIdentity = 11,
    Workspace = 12,
    Download = 13,
    Provenance = 14,
    Package = 15,
    Activation = 16,
    Readback = 17,
    Cleanup = 18
}

internal static class WindowsUpdatePreparation
{
    private const string Repository = "fengie/heaven_booksite";
    private const string Api = "https://api.github.com/repos/" + Repository + "/";
    private const string SignerWorkflow = Repository + "/.github/workflows/booksite-windows.yml";
    private const string Predicate = "https://slsa.dev/provenance/v1";
    private const int MaxVerifierOutput = 2 * 1024 * 1024;
    private const long StageReserve = 769L * 1024 * 1024;
    private static readonly EnumerationOptions Entries = new() {
        AttributesToSkip = 0, IgnoreInaccessible = false, RecurseSubdirectories = false
    };

    private sealed class UnsettledVerifierException() : IOException("Verifier exit requires reconciliation.");

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidDataException(message);
    }

    // Explicit operator route. The caller selects a previously trusted gh.exe;
    // no PATH lookup, tool installation, sign-in prompt, or credential reading.
    // The CLI can use its existing configured authentication for attestations.
    public static async Task<PreparedWindowsUpdate> VerifyReleaseAsync(string trustedGh, Version version, CancellationToken token,
        ReleaseVerificationPin? pin = null)
    {
        var executable = ValidateVerifierPath(trustedGh);
        using var client = WindowsReleaseCheck.CreatePublicClient();
        return await VerifyAsync(client, version, Path.GetTempPath(),
            (archive, expected, ct) => VerifyWithGhAsync(executable, archive, expected, ct), token, pin);
    }

    // Manual installation requires both explicit pins and the already trusted
    // verifier. The normal GUI has no path to this activation operation.
    internal static Task<WindowsInstallSelection> InstallReleaseAsync(string trustedGh, Version version,
        ReleaseVerificationPin pin, CancellationToken token, Action<WindowsInstallStage>? report = null)
    {
        report?.Invoke(WindowsInstallStage.Verifier);
        var executable = ValidateVerifierPath(trustedGh);
        report?.Invoke(WindowsInstallStage.Workspace);
        return InstallIntoAsync(executable, version, pin, WindowsInstallTransaction.LocalRoot(create: true), token, report);
    }

    // The same signed preparation pipeline is exercised against the actual
    // retained release in a disposable CI root, not a separate test installer.
    internal static async Task<WindowsInstallSelection> InstallIntoAsync(string trustedGh, Version version,
        ReleaseVerificationPin pin, string root, CancellationToken token, Action<WindowsInstallStage>? report = null)
    {
        report?.Invoke(WindowsInstallStage.Verifier);
        var executable = ValidateVerifierPath(trustedGh);
        WindowsInstallSelection? selection = null;
        using var client = WindowsReleaseCheck.CreatePublicClient();
        await VerifyAsync(client, version, root,
            (archive, expected, ct) => VerifyWithGhAsync(executable, archive, expected, ct),
            token, pin, async (stage, ct) =>
            {
                selection = await WindowsInstallTransaction.PublishAsync(root, stage,
                    WindowsInstallTransaction.CheckInstalledHealthAsync, ct);
            }, report);
        return selection ?? throw new IOException("No verified installed selection.");
    }

    internal static async Task<PreparedWindowsUpdate> VerifyAsync(HttpClient client, Version version, string root,
        Func<string, WindowsReleaseObservation, CancellationToken, Task<byte[]>> verify, CancellationToken token,
        ReleaseVerificationPin? pin = null,
        Func<StagedWindowsPackage, CancellationToken, Task>? publishVerifiedStage = null,
        Action<WindowsInstallStage>? report = null)
    {
        report?.Invoke(WindowsInstallStage.ReleaseIdentity);
        Require(publishVerifiedStage is null || pin is not null, "Installation requires explicit release identity.");
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromMinutes(4));
        var ct = deadline.Token;
        ct.ThrowIfCancellationRequested();
        if (pin is not null)
            Require(IsLowerHex(pin.SourceSha, 40) && IsLowerHex(pin.ArchiveSha256, 64),
                "Invalid expected release identity.");
        var expected = await WindowsReleaseCheck.ObserveVersionAsync(client, version, ct);
        if (pin is not null)
            Require(expected.SourceSha == pin.SourceSha && expected.ArchiveSha256 == pin.ArchiveSha256,
                "Release differs from the explicitly expected identity.");
        report?.Invoke(WindowsInstallStage.Workspace);
        var basePath = Path.GetFullPath(root);
        AssertPlainDirectory(basePath);
        Require(new DriveInfo(Path.GetPathRoot(basePath)!).AvailableFreeSpace >=
            expected.ArchiveBytes + expected.ChecksumsBytes + StageReserve, "Insufficient update preparation capacity.");
        var workspace = Path.Combine(basePath, "booksite-prepare-" + Guid.NewGuid().ToString("N"));
        Require(!File.Exists(workspace) && !Directory.Exists(workspace), "Preparation workspace already exists.");
        Directory.CreateDirectory(workspace);
        AssertPlainDirectory(workspace);
        Require(!Directory.EnumerateFileSystemEntries(workspace, "*", Entries).Any(), "Preparation workspace is not empty.");

        var archive = Path.Combine(workspace, "HeavenBooksite-v" + version.ToString(3) + "-win-x64.zip");
        var checksums = Path.Combine(workspace, "SHA256SUMS.txt");
        StagedWindowsPackage? stage = null;
        bool retainWorkspace = false;
        try
        {
            report?.Invoke(WindowsInstallStage.Download);
            await DownloadAsync(client, expected.ArchiveId, expected.ArchiveBytes, expected.ArchiveSha256, archive, ct);
            await DownloadAsync(client, expected.ChecksumsId, expected.ChecksumsBytes, expected.ChecksumsSha256, checksums, ct);
            var expectedSums = Encoding.ASCII.GetBytes(expected.ArchiveSha256 + "  " + Path.GetFileName(archive) + "\n");
            Require((await File.ReadAllBytesAsync(checksums, ct)).SequenceEqual(expectedSums), "Checksum file differs from selected archive.");
            Require(await WindowsReleaseCheck.ObserveVersionAsync(client, version, ct) == expected,
                "Release changed during download.");

            // Hold the exact archive read-only through the trusted verifier and
            // extraction. No ZIP is parsed before signed provenance succeeds.
            await using var input = new FileStream(archive, FileMode.Open, FileAccess.Read, FileShare.Read,
                65536, FileOptions.Asynchronous | FileOptions.SequentialScan);
            Require(input.Length == expected.ArchiveBytes, "Archive changed before verification.");
            report?.Invoke(WindowsInstallStage.Provenance);
            var signed = await verify(archive, expected, ct);
            ValidateAttestation(signed, expected);
            Require(await WindowsReleaseCheck.ObserveVersionAsync(client, version, ct) == expected,
                "Release changed during provenance verification.");
            report?.Invoke(WindowsInstallStage.Package);
            stage = await WindowsPackageStaging.StageAsync(input,
                new ExpectedWindowsPackage(version, expected.SourceSha, expected.ArchiveBytes, expected.ArchiveSha256), workspace, ct);
            ct.ThrowIfCancellationRequested();
            // Publication is reachable only after signed provenance, stable
            // release identity, and complete verified native stage readback.
            if (publishVerifiedStage is not null)
            {
                report?.Invoke(WindowsInstallStage.Activation);
                await publishVerifiedStage(stage, ct);
            }
            return new PreparedWindowsUpdate(stage.Version, stage.SourceSha, stage.ArchiveSha256,
                expected.Immutable, stage.PayloadBytes, stage.FileCount);
        }
        catch (UnsettledVerifierException)
        {
            // An unknown verifier lifetime must not be treated as permission
            // to delete the path it might still hold.
            retainWorkspace = true;
            throw;
        }
        finally
        {
            try
            {
                if (!retainWorkspace) CleanupWorkspace(workspace, archive, checksums, stage?.DirectoryPath);
            }
            catch
            {
                report?.Invoke(WindowsInstallStage.Cleanup);
                throw;
            }
        }
    }

    private static bool IsLowerHex(string value, int length) =>
        value.Length == length && value.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');

    private static bool AllowedAssetRedirect(Uri uri) =>
        uri.IsAbsoluteUri && uri.Scheme == Uri.UriSchemeHttps && uri.Port == 443 &&
        string.IsNullOrEmpty(uri.UserInfo) && string.IsNullOrEmpty(uri.Fragment) &&
        uri.Host is "release-assets.githubusercontent.com" or "objects.githubusercontent.com";

    private static async Task DownloadAsync(HttpClient client, long assetId, long length, string digest, string output,
        CancellationToken token)
    {
        var uri = new Uri(Api + "releases/assets/" + assetId.ToString(CultureInfo.InvariantCulture));
        for (var hop = 0; hop <= 1; hop++)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, uri);
            request.Headers.UserAgent.ParseAdd("HeavenBooksite-Desktop/1.0");
            request.Headers.Accept.ParseAdd("application/octet-stream");
            request.Headers.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoCache = true };
            if (hop == 0) request.Headers.Add("X-GitHub-Api-Version", "2022-11-28");
            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token);
            Require(response.RequestMessage?.RequestUri == uri, "Unexpected asset response route.");
            if (response.StatusCode == HttpStatusCode.Redirect)
            {
                var redirect = response.Headers.Location;
                Require(hop == 0 && redirect is not null && AllowedAssetRedirect(redirect), "Unapproved release asset redirect.");
                uri = redirect!;
                continue;
            }
            Require(response.StatusCode == HttpStatusCode.OK &&
                (response.Content.Headers.ContentLength is null || response.Content.Headers.ContentLength == length) &&
                response.Content.Headers.ContentEncoding.Count == 0 &&
                response.Content.Headers.ContentType?.MediaType is not ("application/json" or "application/vnd.github+json"),
                "Release asset is not the selected binary.");
            AssertPlainDirectory(Path.GetDirectoryName(output)!);
            await using var input = await response.Content.ReadAsStreamAsync(token);
            await using var file = new FileStream(output, FileMode.CreateNew, FileAccess.Write, FileShare.None,
                65536, FileOptions.Asynchronous | FileOptions.SequentialScan);
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            var buffer = new byte[65536];
            long total = 0;
            while (true)
            {
                var read = await input.ReadAsync(buffer.AsMemory(), token);
                if (read == 0) break;
                Require(read <= length - total, "Release asset exceeds expected length.");
                total += read;
                hash.AppendData(buffer, 0, read);
                await file.WriteAsync(buffer.AsMemory(0, read), token);
            }
            Require(total == length && Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant() == digest,
                "Release asset identity mismatch.");
            await file.FlushAsync(token);
            return;
        }
        throw new InvalidDataException("Release asset redirect limit exceeded.");
    }

    // These fields are from gh's cryptographically verified certificate
    // result, not the workflow-controlled predicate. Pin immutable GitHub
    // repository/owner IDs as well as source, signer and hosted runner.
    internal static void ValidateAttestation(byte[] json, WindowsReleaseObservation expected)
    {
        Require(json.Length is > 0 and <= MaxVerifierOutput, "Invalid verifier result size.");
        try
        {
            using var document = JsonDocument.Parse(json, new JsonDocumentOptions { MaxDepth = 32 });
            var rows = document.RootElement;
            Require(rows.ValueKind == JsonValueKind.Array && rows.GetArrayLength() is > 0 and <= 10,
                "No bounded verified attestations.");
            foreach (var row in rows.EnumerateArray())
            {
                var result = Member(row, "verificationResult");
                var cert = Member(Member(result, "signature"), "certificate");
                var signer = Text(cert, "buildSignerURI");
                var expectedSigner = "https://github.com/" + SignerWorkflow + "@";
                Require(Text(cert, "issuer") == "https://token.actions.githubusercontent.com" &&
                    Text(cert, "sourceRepositoryURI") == "https://github.com/" + Repository &&
                    Text(cert, "sourceRepositoryIdentifier") == "1482643458" &&
                    Text(cert, "sourceRepositoryOwnerIdentifier") == "113162955" &&
                    Text(cert, "sourceRepositoryDigest") == expected.SourceSha &&
                    Text(cert, "sourceRepositoryRef") == "refs/heads/main" &&
                    Text(cert, "buildSignerDigest") == expected.SourceSha &&
                    (signer == expectedSigner + "refs/heads/main" || signer == expectedSigner + expected.SourceSha) &&
                    Text(cert, "runnerEnvironment") == "github-hosted" && Text(cert, "buildTrigger") == "push",
                    "Verified certificate identity mismatch.");
                var timestamps = Member(result, "verifiedTimestamps");
                Require(timestamps.ValueKind == JsonValueKind.Array && timestamps.GetArrayLength() > 0, "Verified timestamp missing.");
                var statement = Member(result, "statement");
                var subjects = Member(statement, "subject");
                Require(Text(statement, "predicateType") == Predicate && subjects.ValueKind == JsonValueKind.Array &&
                    subjects.GetArrayLength() is > 0 and <= 64 &&
                    subjects.EnumerateArray().Any(subject => Text(Member(subject, "digest"), "sha256") == expected.ArchiveSha256),
                    "Verified attestation does not bind the archive.");
            }
        }
        catch (JsonException) { throw new InvalidDataException("Malformed verifier result."); }
    }

    private static JsonElement Member(JsonElement value, string key)
    {
        Require(value.ValueKind == JsonValueKind.Object, "Invalid verified object.");
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var property in value.EnumerateObject())
            Require(names.Add(property.Name), "Duplicate verified field.");
        if (!value.TryGetProperty(key, out var member)) throw new InvalidDataException("Verified field missing.");
        return member;
    }
    private static string Text(JsonElement value, string key)
    {
        var member = Member(value, key);
        Require(member.ValueKind == JsonValueKind.String, "Invalid verified field.");
        return member.GetString()!;
    }

    private static string ValidateVerifierPath(string verifier)
    {
        Require(Path.IsPathFullyQualified(verifier) &&
            string.Equals(Path.GetFileName(verifier), "gh.exe", StringComparison.OrdinalIgnoreCase),
            "Select an existing trusted local gh.exe explicitly.");
        var path = Path.GetFullPath(verifier);
        AssertPlainDirectory(Path.GetDirectoryName(path)!);
        AssertPlainFile(path);
        return path;
    }

    internal static ProcessStartInfo BuildVerifierStartInfo(string trustedGh, string archive, WindowsReleaseObservation expected)
    {
        var start = new ProcessStartInfo(ValidateVerifierPath(trustedGh)) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true,
            WorkingDirectory = Path.GetDirectoryName(archive)!
        };
        foreach (var arg in new[] { "attestation", "verify", archive,
            "--repo", Repository, "--hostname", "github.com",
            "--source-digest", expected.SourceSha, "--source-ref", "refs/heads/main",
            "--signer-workflow", SignerWorkflow, "--deny-self-hosted-runners",
            "--predicate-type", Predicate, "--format", "json", "--limit", "10" })
            start.ArgumentList.Add(arg);
        start.Environment["GH_HOST"] = "github.com";
        start.Environment["GH_PROMPT_DISABLED"] = "1";
        start.Environment["GH_NO_UPDATE_NOTIFIER"] = "1";
        start.Environment["GH_NO_EXTENSION_UPDATE_NOTIFIER"] = "1";
        start.Environment["GH_NO_TELEMETRY"] = "1";
        start.Environment.Remove("GH_DEBUG");
        start.Environment.Remove("GH_FORCE_TTY");
        return start;
    }

    private static async Task<byte[]> VerifyWithGhAsync(string trustedGh, string archive, WindowsReleaseObservation expected,
        CancellationToken token)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(90));
        var ct = deadline.Token;
        ct.ThrowIfCancellationRequested();
        using var process = Process.Start(BuildVerifierStartInfo(trustedGh, archive, expected))
            ?? throw new InvalidDataException("Trusted verifier could not start.");
        process.StandardInput.Close();
        var output = CaptureAsync(process.StandardOutput.BaseStream, MaxVerifierOutput, deadline);
        var errors = CaptureAsync(process.StandardError.BaseStream, 65536, deadline);
        var exit = process.WaitForExitAsync(ct);
        var settled = Task.WhenAll(output, errors, exit);
        try
        {
            await settled.WaitAsync(ct);
            Require(process.ExitCode == 0, "Signed provenance verification failed.");
            return await output;
        }
        catch
        {
            deadline.Cancel();
            try
            {
                if (!process.HasExited) process.Kill(entireProcessTree: true);
                using var cleanup = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                await process.WaitForExitAsync(cleanup.Token);
                // A completed (even faulted) capture must actually have
                // settled before allowing its owned archive to be removed.
                try { await settled.WaitAsync(cleanup.Token); }
                catch when (settled.IsCompleted) { }
                if (!settled.IsCompleted || !process.HasExited) throw new UnsettledVerifierException();
            }
            catch { throw new UnsettledVerifierException(); }
            // Never expose child output, environment, or provider failure text.
            token.ThrowIfCancellationRequested();
            throw new InvalidDataException("Signed provenance verifier did not complete successfully.");
        }
    }

    private static async Task<byte[]> CaptureAsync(Stream stream, int limit, CancellationTokenSource deadline)
    {
        using var output = new MemoryStream();
        var buffer = new byte[8192];
        while (true)
        {
            var read = await stream.ReadAsync(buffer.AsMemory(), deadline.Token);
            if (read == 0) break;
            if (read > limit - output.Length)
            {
                deadline.Cancel();
                throw new InvalidDataException("Verifier output limit exceeded.");
            }
            output.Write(buffer, 0, read);
        }
        return output.ToArray();
    }

    private static void AssertPlainDirectory(string directory)
    {
        var root = Path.GetPathRoot(directory);
        Require(root is { Length: 3 } && root[1] == ':' && new DriveInfo(root).DriveType == DriveType.Fixed,
            "Local fixed-volume staging required.");
        for (var item = new DirectoryInfo(directory); item is not null; item = item.Parent)
        {
            var attributes = File.GetAttributes(item.FullName);
            Require((attributes & FileAttributes.Directory) != 0 &&
                (attributes & FileAttributes.ReparsePoint) == 0, "Unsafe preparation directory.");
        }
    }
    private static void AssertPlainFile(string path)
    {
        Require((File.GetAttributes(path) &
            (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)) == 0, "Unsafe preparation file.");
    }

    // Only the exact freshly owned workspace is removed, never a caller's
    // root. Unknown entries and links hold cleanup for explicit reconciliation.
    // This is not a lock against hostile same-user filesystem mutation.
    private static void CleanupWorkspace(string workspace, string archive, string checksums, string? stage)
    {
        try
        {
            AssertPlainDirectory(workspace);
            var entries = Directory.GetFileSystemEntries(workspace, "*", Entries);
            foreach (var entry in entries)
            {
                if (entry == archive || entry == checksums) AssertPlainFile(entry);
                else if (stage is not null && entry == stage) CheckPlainTree(stage);
                else throw new IOException("Unknown preparation entry.");
            }
            foreach (var entry in entries)
            {
                if (entry == stage) Directory.Delete(entry, recursive: true);
                else File.Delete(entry);
            }
            Directory.Delete(workspace);
        }
        catch { throw new IOException("Owned preparation cleanup requires reconciliation."); }
    }
    private static void CheckPlainTree(string directory)
    {
        var pending = new Stack<string>();
        pending.Push(directory);
        while (pending.TryPop(out var path))
        {
            AssertPlainDirectory(path);
            foreach (var entry in Directory.EnumerateFileSystemEntries(path, "*", Entries))
            {
                if ((File.GetAttributes(entry) & FileAttributes.Directory) != 0) pending.Push(entry);
                else AssertPlainFile(entry);
            }
        }
    }
}
