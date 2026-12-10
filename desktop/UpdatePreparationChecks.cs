using System.IO.Compression;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Heaven.Desktop;

internal static class UpdatePreparationChecks
{
    private const string Source = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    private const string Root = "/repos/fengie/heaven_booksite/";
    private const string Tag = "v0.2.0";
    private const string ArchiveName = "HeavenBooksite-" + Tag + "-win-x64.zip";
    private static readonly Version Version = new(0, 2, 0);
    private static string Digest(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();

    private static byte[] MakeArchive()
    {
        var executable = Encoding.ASCII.GetBytes("MZ synthetic verification-only fixture");
        var manifest = JsonSerializer.SerializeToUtf8Bytes(new {
            schema = "heaven-desktop-candidate/v1", product = "HeavenBooksite", version = "0.2.0",
            source = Source, architecture = "win-x64", packaged_policy_tests = "passed", publication = "candidate-only",
            files = new[] { new { path = "HeavenBooksite.exe", bytes = executable.Length, sha256 = Digest(executable) } }
        });
        using var memory = new MemoryStream();
        using (var zip = new ZipArchive(memory, ZipArchiveMode.Create, leaveOpen: true))
        {
            foreach (var (name, bytes) in new[] { ("candidate-manifest.json", manifest), ("HeavenBooksite.exe", executable) })
            {
                var entry = zip.CreateEntry(name);
                entry.ExternalAttributes = 0;
                using var output = entry.Open();
                output.Write(bytes);
            }
        }
        return memory.ToArray();
    }

    private static byte[] CertificateResult(string archiveDigest, string repositoryId = "1482643458",
        string ownerId = "113162955", string source = Source, string runner = "github-hosted",
        string signer = "https://github.com/fengie/heaven_booksite/.github/workflows/booksite-windows.yml@refs/heads/main",
        string predicateType = "https://slsa.dev/provenance/v1")
        => JsonSerializer.SerializeToUtf8Bytes(new[] { new { verificationResult = new {
            signature = new { certificate = new {
                issuer = "https://token.actions.githubusercontent.com",
                sourceRepositoryIdentifier = repositoryId, sourceRepositoryOwnerIdentifier = ownerId,
                sourceRepositoryURI = "https://github.com/fengie/heaven_booksite",
                sourceRepositoryDigest = source, sourceRepositoryRef = "refs/heads/main",
                buildSignerURI = signer, buildSignerDigest = source, runnerEnvironment = runner, buildTrigger = "push"
            }},
            verifiedTimestamps = new[] { new { type = "Tlog", timestamp = "2026-12-06T10:00:00Z" } },
            statement = new { predicateType, subject = new[] { new { name = ArchiveName, digest = new { sha256 = archiveDigest } } } }
        } } });

    private static void Require(bool value, string label)
    {
        if (!value) throw new Exception("Update preparation fixture: " + label);
    }

    public static async Task RunAsync()
    {
        var archive = MakeArchive();
        var sums = Encoding.ASCII.GetBytes(Digest(archive) + "  " + ArchiveName + "\n");
        var observation = new WindowsReleaseObservation(Version, Source, false, 17,
            "2026-12-06T10:00:00Z", 101, archive.LongLength, Digest(archive), 102, sums.LongLength, Digest(sums));
        var verified = CertificateResult(observation.ArchiveSha256);
        WindowsUpdatePreparation.ValidateAttestation(verified, observation);
        // The trusted CLI authenticates the certificate; this consumer pins the
        // cryptographically verified identity, not workflow-controlled prose.
        foreach (var invalid in new[] {
            CertificateResult(observation.ArchiveSha256, repositoryId: "1"),
            CertificateResult(observation.ArchiveSha256, ownerId: "2"),
            CertificateResult(observation.ArchiveSha256, source: new string('b', 40)),
            CertificateResult(observation.ArchiveSha256, runner: "self-hosted"),
            CertificateResult(observation.ArchiveSha256, signer: "https://github.com/other/repo/.github/workflows/booksite-windows.yml@refs/heads/main"),
            CertificateResult(observation.ArchiveSha256, predicateType: "wrong"),
            CertificateResult(new string('f', 64)), Encoding.UTF8.GetBytes("[]"),
            Encoding.UTF8.GetBytes("[{\"verificationResult\":{\"signature\":{},\"signature\":{}}}]"),
            new byte[2 * 1024 * 1024 + 1]
        })
        {
            try { WindowsUpdatePreparation.ValidateAttestation(invalid, observation); throw new Exception("invalid attestation accepted"); }
            catch (InvalidDataException) { }
        }

        var root = Path.Combine(Path.GetTempPath(), "booksite-update-fixture-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var foreign = Path.Combine(root, "foreign.txt");
        File.WriteAllText(foreign, "preserve");
        try
        {
            int verifies = 0, tagReads = 0, releaseReads = 0;
            var calls = new List<string>();
            object Release(bool changed = false) => new {
                id = observation.ReleaseId, tag_name = Tag, draft = false, prerelease = true,
                immutable = changed, target_commitish = Source, published_at = observation.PublishedAt,
                assets = new[] {
                    new { id = 101L, name = ArchiveName, state = "uploaded", size = archive.LongLength, digest = "sha256:" + Digest(archive) },
                    new { id = 102L, name = "SHA256SUMS.txt", state = "uploaded", size = sums.LongLength, digest = "sha256:" + Digest(sums) }
                }
            };
            HttpResponseMessage Json(object value) => new(HttpStatusCode.OK) {
                Content = new StringContent(JsonSerializer.Serialize(value), Encoding.UTF8, "application/json") };
            HttpResponseMessage Bytes(byte[] value) => new(HttpStatusCode.OK) {
                Content = new ByteArrayContent(value) };
            HttpResponseMessage Redirect(string location) => new(HttpStatusCode.Redirect) {
                Headers = { Location = new Uri(location) } };
            HttpResponseMessage Reply(HttpRequestMessage request, string mode)
            {
                var uri = request.RequestUri!;
                calls.Add(uri.Host + uri.PathAndQuery);
                if (uri.Host == "release-assets.githubusercontent.com")
                    return mode == "second-redirect" ? Redirect("https://release-assets.githubusercontent.com/again") : Bytes(archive);
                if (uri.Host != "api.github.com") throw new Exception("unapproved host contacted");
                return uri.PathAndQuery switch {
                    Root + "releases/tags/" + Tag => Json(Release(mode == "metadata-moved" && ++releaseReads > 1)),
                    Root + "git/ref/tags/" + Tag => Json(new { @ref = "refs/tags/" + Tag,
                        @object = new { type = "commit", sha = mode == "tag-moved" && ++tagReads > 2 ? new string('b',40) : Source } }),
                    Root + "releases/assets/101" => mode switch {
                        "foreign-redirect" => Redirect("https://release-assets.githubusercontent.com.evil.test/archive"),
                        "http-redirect" => Redirect("http://release-assets.githubusercontent.com/archive"),
                        "credential-redirect" => Redirect("https://user:secret@release-assets.githubusercontent.com/archive"),
                        "port-redirect" => Redirect("https://release-assets.githubusercontent.com:444/archive"),
                        "corrupt" => Bytes(new byte[archive.Length]),
                        "oversized" => Bytes(new byte[archive.Length + 1]),
                        "short" => Bytes(archive[..^1]),
                        "provider-json" => Json(new { message = "not an asset" }),
                        "provider-error" => new HttpResponseMessage(HttpStatusCode.Forbidden),
                        "direct" => Bytes(archive),
                        _ => Redirect("https://release-assets.githubusercontent.com/archive?fixture=1")
                    },
                    Root + "releases/assets/102" => Bytes(mode == "bad-sums" ? new byte[sums.Length] : sums),
                    _ => throw new Exception("unexpected release route")
                };
            }

            foreach (var mode in new[] { "direct", "redirect", "foreign-redirect", "http-redirect", "credential-redirect",
                "port-redirect", "second-redirect", "corrupt", "oversized", "short", "provider-json", "provider-error",
                "bad-sums", "tag-moved", "metadata-moved", "signature-rejected" })
            {
                verifies = tagReads = releaseReads = 0;
                calls.Clear();
                var reported = new List<WindowsInstallStage>();
                using var client = new HttpClient(new Fixture(request => Reply(request, mode)));
                Task<byte[]> Verify(string path, WindowsReleaseObservation expected, CancellationToken token)
                {
                    verifies++;
                    Require(expected == observation && File.ReadAllBytes(path).SequenceEqual(archive), "verifier exact archive");
                    Require(!Directory.EnumerateDirectories(root).SelectMany(Directory.EnumerateDirectories)
                        .Any(), "no extracted stage before signature verification");
                    return Task.FromResult(mode == "signature-rejected"
                        ? CertificateResult(observation.ArchiveSha256, repositoryId: "wrong") : verified);
                }
                try
                {
                    var evidence = await WindowsUpdatePreparation.VerifyAsync(client, Version, root, Verify, default,
                        report: reported.Add);
                    Require(mode is "direct" or "redirect", "invalid preparation accepted: " + mode);
                    Require(evidence.Version == Version && evidence.SourceSha == Source &&
                        evidence.ArchiveSha256 == observation.ArchiveSha256 && evidence.FileCount == 1 &&
                        !evidence.Immutable && verifies == 1, "authenticated staging evidence");
                    Require(reported.SequenceEqual(new[] { WindowsInstallStage.ReleaseIdentity,
                        WindowsInstallStage.Workspace, WindowsInstallStage.Download,
                        WindowsInstallStage.Provenance, WindowsInstallStage.Package }), "ordered preparation phases");
                }
                catch (InvalidDataException)
                {
                    Require(mode is not ("direct" or "redirect"), "valid preparation denied: " + mode);
                    if (mode != "signature-rejected")
                        Require(verifies == 0, "invalid download reached verifier: " + mode);
                    Require(reported.Last() == (mode == "signature-rejected" ?
                        WindowsInstallStage.Provenance : WindowsInstallStage.Download), "failure phase: " + mode);
                }
                Require(Directory.GetFileSystemEntries(root).SequenceEqual(new[] { foreign }) &&
                    File.ReadAllText(foreign) == "preserve", "owned workspace cleanup: " + mode);
                Require(!calls.Any(call => call.Contains("evil.test")), "foreign request escaped allowlist");
            }

            // Explicit pinned verification must not follow a moved release or
            // download even one asset before matching both expected identities.
            foreach (var pin in new[] {
                new ReleaseVerificationPin(new string('b',40), observation.ArchiveSha256),
                new ReleaseVerificationPin(Source, new string('f',64)),
                new ReleaseVerificationPin("main", observation.ArchiveSha256),
                new ReleaseVerificationPin(Source, "invalid")
            })
            {
                calls.Clear();
                using var pinned = new HttpClient(new Fixture(request =>
                {
                    Require(!request.RequestUri!.AbsolutePath.Contains("/releases/assets/"),
                        "mismatched pin must stop before downloading");
                    return Reply(request, "direct");
                }));
                try
                {
                    await WindowsUpdatePreparation.VerifyAsync(pinned, Version, root,
                        (_, _, _) => throw new Exception("mismatched pin reached verifier"), default, pin);
                    throw new Exception("mismatched pin accepted");
                }
                catch (InvalidDataException) { }
                Require(Directory.GetFileSystemEntries(root).SequenceEqual(new[] { foreign }),
                    "mismatched pin leaves no workspace");
            }
            using (var pinned = new HttpClient(new Fixture(request => Reply(request, "direct"))))
            {
                var proof = await WindowsUpdatePreparation.VerifyAsync(pinned, Version, root,
                    (_, _, _) => Task.FromResult(verified), default,
                    new ReleaseVerificationPin(Source, observation.ArchiveSha256));
                Require(proof.SourceSha == Source && proof.ArchiveSha256 == observation.ArchiveSha256,
                    "exact pinned release verifies");
                Require(Directory.GetFileSystemEntries(root).SequenceEqual(new[] { foreign }),
                    "pinned preparation cleanup");
            }

            using var stopped = new CancellationTokenSource();
            stopped.Cancel();
            using var unused = new HttpClient(new Fixture(_ => throw new Exception("cancelled network request")));
            try
            {
                await WindowsUpdatePreparation.VerifyAsync(unused, Version, root,
                    (_, _, _) => throw new Exception("cancelled signature verification"), stopped.Token);
                throw new Exception("cancelled preparation accepted");
            }
            catch (OperationCanceledException) { }
            Require(Directory.GetFileSystemEntries(root).SequenceEqual(new[] { foreign }), "cancelled preparation leaves no files");

            // Test command construction only. No fixture executable is launched.
            var verifierPath = Path.Combine(root, "gh.exe");
            File.WriteAllBytes(verifierPath, Encoding.ASCII.GetBytes("not executable"));
            var start = WindowsUpdatePreparation.BuildVerifierStartInfo(verifierPath, Path.Combine(root, ArchiveName), observation);
            var args = start.ArgumentList.ToArray();
            Require(start.FileName == verifierPath && !start.UseShellExecute && start.CreateNoWindow &&
                start.RedirectStandardOutput && start.RedirectStandardError && start.RedirectStandardInput &&
                args.SequenceEqual(new[] { "attestation", "verify", Path.Combine(root, ArchiveName),
                    "--repo", "fengie/heaven_booksite", "--hostname", "github.com",
                    "--source-digest", Source, "--source-ref", "refs/heads/main",
                    "--signer-workflow", "fengie/heaven_booksite/.github/workflows/booksite-windows.yml",
                    "--deny-self-hosted-runners", "--predicate-type", "https://slsa.dev/provenance/v1",
                    "--format", "json", "--limit", "10" }), "trusted verifier exact command");
            Require(start.Environment["GH_PROMPT_DISABLED"] == "1", "noninteractive verifier");
            try
            {
                WindowsUpdatePreparation.BuildVerifierStartInfo("gh.exe", Path.Combine(root, ArchiveName), observation);
                throw new Exception("PATH-based verifier accepted");
            }
            catch (InvalidDataException) { }
            File.Delete(verifierPath);
        }
        finally { Directory.Delete(root, recursive: true); }
    }

    private sealed class Fixture(Func<HttpRequestMessage, HttpResponseMessage> reply) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            Require(request.Method == HttpMethod.Get && request.RequestUri!.Scheme == "https" &&
                request.RequestUri.Port == 443 && request.Headers.Authorization is null &&
                !request.Headers.Contains("Cookie"), "fixed credential-free request");
            var response = reply(request);
            response.RequestMessage = request;
            return Task.FromResult(response);
        }
    }
}
