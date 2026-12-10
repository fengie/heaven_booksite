using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Security.Cryptography;

namespace Heaven.Desktop;

internal static class PolicyChecks
{
    public static async Task RunAsync()
    {
        await VerifyReleaseDiscoveryAsync();
        await PackageStagingChecks.RunAsync();
        await UpdatePreparationChecks.RunAsync();
        await InstallTransactionChecks.RunAsync();
        const string releaseOrigin = "https://release.example.test";
        const string savedOrigin = "https://recovery.example.test:14443";
        Require(OriginPolicy.SelectStartupOrigin(null, null) is null, "unconfigured first launch");
        Require(OriginPolicy.SelectStartupOrigin(null, releaseOrigin)?.Origin.AbsoluteUri ==
            releaseOrigin + "/", "release-configured first launch");
        Require(OriginPolicy.SelectStartupOrigin(savedOrigin, releaseOrigin)?.Origin.AbsoluteUri ==
            savedOrigin + "/", "explicit override takes precedence");
        Require(OriginPolicy.SelectStartupOrigin(savedOrigin, null)?.Origin.AbsoluteUri ==
            savedOrigin + "/", "existing saved origin remains supported");
        VerifySavedOriginReplacement(OriginPolicy.Parse(savedOrigin), OriginPolicy.Parse(releaseOrigin));
        foreach (var badOrigin in new[] { "", "http://release.example.test", "https://release.example.test/studio",
            "https://user:secret@release.example.test/", "https://release.example.test/?secret=x" })
        {
            try { OriginPolicy.SelectStartupOrigin(badOrigin, releaseOrigin); throw new Exception("accepted invalid saved origin"); }
            catch (ArgumentException) { }
            try { OriginPolicy.SelectStartupOrigin(null, badOrigin); throw new Exception("accepted invalid release origin"); }
            catch (ArgumentException) { }
        }
        var origin = OriginPolicy.Parse("https://books.example.test:14443");
        Require(origin.Allows("https://books.example.test:14443/studio?view=preview"), "same origin");
        Require(BrowserSession.IsUsableHome(origin, origin.Origin.AbsoluteUri, true, 200), "usable browser home");
        Require(!BrowserSession.IsUsableHome(origin, origin.Origin.AbsoluteUri, false, 200), "aborted browser home");
        Require(!BrowserSession.IsUsableHome(origin, origin.Origin.AbsoluteUri, true, 503), "unavailable browser home");
        Require(!BrowserSession.IsUsableHome(origin, "https://other.example.test/", true, 200), "foreign browser home");
        foreach (var denied in new[] {
            "http://books.example.test:14443/", "https://books.example.test/",
            "https://books.example.test.evil.test:14443/", "https://books.example.test:14443@evil.test/",
            "javascript:alert(1)", "file:///C:/Windows/", "data:text/html,hello"
        }) Require(!origin.Allows(denied), "cross-origin navigation");
        foreach (var invalid in new[] { "http://example.test/", "https://user:secret@example.test/",
            "https://example.test/studio", "https://example.test/?secret=x", "https://example.test/#x",
            "https://example.test\\evil.test", "https://example.test/../" })
        {
            try { OriginPolicy.Parse(invalid); throw new Exception("accepted invalid origin"); }
            catch (ArgumentException) { }
        }
        Require(OriginPolicy.Parse("https://EXAMPLE.test:443").ProfileKey ==
            OriginPolicy.Parse("https://example.test/").ProfileKey, "normalized profile");
        Require(origin.ProfileKey != OriginPolicy.Parse("https://books.example.test/").ProfileKey, "port isolation");
        Require(OriginPolicy.IsExternalHttps("https://other.example.test/read"), "external HTTPS");
        Require(!OriginPolicy.IsExternalHttps("https://user:pass@other.example.test/"), "credentialed link");
        Require(!OriginPolicy.IsExternalHttps("ms-settings:"), "custom scheme");
        const string book = "https://books.example.test:14443";
        const string reviewQuery = "?chapter=opening&view=alternatives&left=draft&right=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa&alternative=review-download";
        const string reviewAttachment = "attachment; filename=\"booksite-chapter-review.json\"";
        const string sourceAttachment = "attachment; filename=\"booksite-import-source.txt\"";
        const string source = book + "/studio/novels/one?view=import-source";
        Require(origin.AllowsStudioExport(book + "/studio" + reviewQuery, "application/json", reviewAttachment, 512),
            "owner review attachment");
        Require(origin.AllowsStudioExport(book + "/account/novels/one" + reviewQuery, "application/json; charset=utf-8",
            reviewAttachment, 512), "member review attachment");
        const string draftReviewQuery = "?chapter=opening&view=review-draft&alternative=review-download";
        const string draftReviewAttachment = "attachment; filename=\"booksite-saved-draft-review.json\"";
        Require(origin.AllowsStudioExport(book + "/studio" + draftReviewQuery, "application/json", draftReviewAttachment, 512),
            "owner saved draft review attachment");
        Require(origin.AllowsStudioExport(book + "/account/novels/one" + draftReviewQuery, "application/json", draftReviewAttachment, 512),
            "member saved draft review attachment");
        Require(!origin.AllowsStudioExport(book + "/studio" + draftReviewQuery, "application/json", reviewAttachment, 512),
            "saved draft review rejects the paired attachment filename");
        Require(!origin.AllowsStudioExport(book + "/studio" + draftReviewQuery + "&left=draft", "application/json", draftReviewAttachment, 512),
            "saved draft review rejects unexpected selections");
        const string editionReviewQuery = "?view=editions&left=.original&right=one&export=review";
        const string editionReviewAttachment = "attachment; filename=\"booksite-edition-review.json\"";
        Require(origin.AllowsStudioExport(book + "/studio/novels" + editionReviewQuery, "application/json", editionReviewAttachment, 8 * 1024 * 1024),
            "owner edition review attachment");
        Require(origin.AllowsStudioExport(book + "/account/novels" + editionReviewQuery.Replace(".original", "two"),
            "application/json", editionReviewAttachment, 512), "member edition review attachment");
        const string readableReviewAttachment = "attachment; filename=\"booksite-edition-review.txt\"";
        Require(origin.AllowsStudioExport(book + "/studio/novels" + editionReviewQuery,
            "text/plain; charset=utf-8", readableReviewAttachment, 512), "offline edition review attachment");
        Require(!origin.AllowsStudioExport(book + "/studio/novels" + editionReviewQuery,
            "text/html", readableReviewAttachment, 512), "offline edition review requires plain text");
        Require(!origin.AllowsStudioExport(book + "/studio" + editionReviewQuery, "application/json", editionReviewAttachment, 512),
            "edition review requires the novel studio");
        Require(!origin.AllowsStudioExport(book + "/studio/novels" + editionReviewQuery, "application/json", editionReviewAttachment, 8 * 1024 * 1024 + 1),
            "oversized edition review attachment");
        Require(!origin.AllowsStudioExport(book + "/studio/novels" + editionReviewQuery + "&mapping=unrelated",
            "application/json", editionReviewAttachment, 512), "edition review rejects extra query parameters");
        Require(origin.AllowsStudioExport(source, "text/plain; charset=utf-8", sourceAttachment, 3 * 1024 * 1024),
            "owner imported manuscript source");
        const string archive = "/studio/novels/one?view=bulk-import-original&source=source-1";
        const string archiveAttachment = "attachment; filename=\"booksite-source-1.zip\"";
        Require(origin.AllowsStudioExport(book + archive, "application/octet-stream", archiveAttachment, 16 * 1024 * 1024),
            "owner exact private original archive");
        Require(origin.AllowsStudioExport(book + archive, "application/octet-stream", archiveAttachment, 0),
            "empty retained original is recoverable");
        Require(!origin.AllowsStudioExport(book + archive, "application/octet-stream", archiveAttachment, null),
            "unknown original length refused");
        Require(!origin.AllowsStudioExport(book + archive, "application/octet-stream", archiveAttachment, 16 * 1024 * 1024 + 1),
            "oversized original refused");
        Require(!origin.AllowsStudioExport(book + archive, "text/html", archiveAttachment, 32),
            "wrong original media refused");
        Require(!origin.AllowsStudioExport(book + archive.Replace("source-1", "source-2"), "application/octet-stream", archiveAttachment, 32),
            "original route must match exact attachment identity");
        Require(!origin.AllowsStudioExport(book + archive.Replace("/studio/", "/account/"), "application/octet-stream", archiveAttachment, 32),
            "member original route refused");
        Require(!origin.AllowsStudioExport(book + archive.Replace("/studio/", "/read/"), "application/octet-stream", archiveAttachment, 32),
            "public original route refused");
        Require(!origin.AllowsStudioExport(book + archive + "&extra=1", "application/octet-stream", archiveAttachment, 32),
            "unexpected original query refused");
        Require(!origin.AllowsStudioExport(book + archive, "application/octet-stream", archiveAttachment.Replace(".zip", ".exe"), 32),
            "executable original name refused");
        const string drafts = "/studio?view=draft-export";
        const string draftAttachment = "attachment; filename=\"booksite-saved-drafts.txt\"";
        Require(origin.AllowsStudioExport(book + drafts, "text/plain", draftAttachment, 8 * 1024 * 1024),
            "saved drafts attachment");
        const string currentDrafts = "?view=draft-export&draftSet=current";
        const string currentAttachment = "attachment; filename=\"booksite-current-drafts.txt\"";
        Require(origin.AllowsStudioExport(book + "/account/novels/one" + currentDrafts, "text/plain", currentAttachment, 512),
            "current private manuscript attachment");
        Require(!origin.AllowsStudioExport(book + "/studio" + currentDrafts, "text/plain", draftAttachment, 512),
            "current draft route rejects the preferred export filename");
        Require(!origin.AllowsStudioExport(book + drafts, "text/plain", currentAttachment, 512),
            "preferred draft route rejects the current export filename");
        Require(!origin.AllowsStudioExport(book + drafts, "text/plain", draftAttachment, 8 * 1024 * 1024 + 1),
            "oversized draft download");
        Require(!origin.AllowsStudioExport(book + "/read/one?view=draft-export", "text/plain", draftAttachment, 512),
            "public reader cannot download private drafts");
        foreach (var denied in new[] {
            "https://other.example.test:14443/studio" + reviewQuery,
            book + "/read/opening" + reviewQuery,
            book + "/studio" + reviewQuery + "&left=draft",
            book + "/studio" + reviewQuery + "#fragment",
            book + "/studio" + reviewQuery.Replace("review-download", "save"),
            book + "/studio/novels/one/settings" + reviewQuery
        }) Require(!origin.AllowsStudioExport(denied, "application/json", reviewAttachment, 512), "invalid review destination");
        Require(!origin.AllowsStudioExport(source, "text/plain", sourceAttachment, null), "unknown size");
        Require(!origin.AllowsStudioExport(source, "text/plain", sourceAttachment, 3 * 1024 * 1024 + 1), "oversized source");
        Require(!origin.AllowsStudioExport(source, "text/html", sourceAttachment, 512), "unexpected media type");
        Require(!origin.AllowsStudioExport(source, "text/plain", "inline; filename=\"booksite-import-source.txt\"", 512),
            "inline response");
        Require(!origin.AllowsStudioExport(source, "text/plain", "attachment; filename=\"booksite-import-source.txt.exe\"", 512),
            "unexpected filename");
        Require(!origin.AllowsStudioExport(source, "text/plain", sourceAttachment + "; filename*=UTF-8''other.exe", 512),
            "conflicting alternate filename");

        var sha = new string('a', 40);
        using var valid = new HttpClient(new Fixture("fengie/heaven_booksite", sha));
        Require(await BackendProbe.ReadAsync(valid, origin, "fengie/heaven_booksite", default) == sha, "revision");
        Require(await BackendProbe.VerifyAsync(valid, origin, "fengie/heaven_booksite", sha, default) ==
            new BackendVerification(0, "verified", sha), "trust, exact revision and anonymous studio denial");
        Require(await BackendProbe.VerifyAsync(valid, origin, "fengie/heaven_booksite", "bad", default) ==
            new BackendVerification(2, "invalid-expected-revision"), "invalid expected revision");
        Require(await BackendProbe.VerifyAsync(valid, origin, "fengie/heaven_booksite", new string('b', 40), default) ==
            new BackendVerification(4, "revision-mismatch", sha), "different installed revision");
        using var publicStudio = new HttpClient(new Fixture("fengie/heaven_booksite", sha, studioPublic: true));
        Require(await BackendProbe.VerifyAsync(publicStudio, origin, "fengie/heaven_booksite", sha, default) ==
            new BackendVerification(5, "studio-denial-unverified", sha), "anonymous studio exposure");
        using var cachedStudio = new HttpClient(new Fixture("fengie/heaven_booksite", sha, studioCached: true));
        Require(await BackendProbe.VerifyAsync(cachedStudio, origin, "fengie/heaven_booksite", sha, default) ==
            new BackendVerification(5, "studio-denial-unverified", sha), "cached studio denial");
        using var untrusted = new HttpClient(new Fixture("fengie/heaven_booksite", sha, tlsError: true));
        Require(await BackendProbe.VerifyAsync(untrusted, origin, "fengie/heaven_booksite", sha, default) ==
            new BackendVerification(6, "https-trust-unverified"), "trusted HTTPS required");

        foreach (var fixture in new[] {
            new Fixture("wrong/product", sha), new Fixture("fengie/heaven_booksite", "unknown"),
            new Fixture("fengie/heaven_booksite", sha, cached: true),
            new Fixture("fengie/heaven_booksite", sha, redirect: true),
            new Fixture("fengie/heaven_booksite", sha, oversized: true)
        })
        {
            using var invalid = new HttpClient(fixture);
            try { await BackendProbe.ReadAsync(invalid, origin, "fengie/heaven_booksite", default); throw new Exception("accepted invalid backend"); }
            catch (InvalidDataException) { }
        }
    }

    // The packaged self-test uses only synthetic HTTP. No GitHub credentials,
    // real downloads, installed update, or production endpoint is contacted.
    private static void VerifySavedOriginReplacement(OriginPolicy original, OriginPolicy updated)
    {
        var directory = Directory.CreateTempSubdirectory("booksite-origin-test-");
        var target = Path.Combine(directory.FullName, "origin.txt");
        try
        {
            Require(original.TrySaveOverride(directory.FullName), "first origin save");
            using (File.Open(target, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                Require(!updated.TrySaveOverride(directory.FullName), "locked origin save is refused");
                Require(File.ReadAllText(target) == original.Origin.AbsoluteUri, "failed save keeps previous origin");
            }
            Require(Directory.GetFileSystemEntries(directory.FullName).SequenceEqual(new[] { target }),
                "failed save cleans its temporary file");
            Require(updated.TrySaveOverride(directory.FullName), "confirmed origin can be replaced");
            Require(File.ReadAllText(target) == updated.Origin.AbsoluteUri, "replacement stores the complete address");
            Require(Directory.GetFileSystemEntries(directory.FullName).SequenceEqual(new[] { target }),
                "successful save leaves one origin file");
        }
        finally
        {
            File.Delete(target);
            directory.Delete();
        }
    }

    private static async Task VerifyReleaseDiscoveryAsync()
    {
        const string source = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const string other = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        const string digest = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc";
        const string inventory = "/repos/fengie/heaven_booksite/releases?per_page=30&page=1";
        const string tagPath = "/repos/fengie/heaven_booksite/git/ref/tags/v0.10.0";
        const string releasePath = "/repos/fengie/heaven_booksite/releases/tags/v0.10.0";
        object Release(string version, long id, bool immutable = false, bool draft = false, bool prerelease = true,
            string revision = source, bool badDigest = false, bool extraAsset = false)
        {
            var tag = "v" + version;
            var name = "HeavenBooksite-" + tag + "-win-x64.zip";
            var sums = Encoding.ASCII.GetBytes(digest + "  " + name + "\n");
            var assets = new List<object> {
                new { id = id * 10 + 1, name, state = "uploaded", size = 46393649,
                    digest = "sha256:" + digest },
                new { id = id * 10 + 2, name = "SHA256SUMS.txt", state = "uploaded", size = sums.Length,
                    digest = "sha256:" + (badDigest ? new string('f', 64) :
                        Convert.ToHexString(SHA256.HashData(sums)).ToLowerInvariant()) }
            };
            if (extraAsset) assets.Add(new { id = id * 10 + 3, name = "unknown.zip" });
            return new { id, tag_name = tag, draft, prerelease, immutable, target_commitish = revision,
                published_at = "2026-12-06T10:00:00Z", assets,
                html_url = "https://untrusted.example.test/download", body = "Untrusted provider prose" };
        }
        object Tag(string revision) => new { @ref = "refs/tags/v0.10.0", @object = new { type = "commit", sha = revision } };
        var latest = Release("0.10.0", 17);
        var older = Release("0.9.0", 16);
        var calls = new List<string>();
        var tagReads = 0;
        async Task<WindowsReleaseObservation?> Check(Func<HttpRequestMessage, HttpResponseMessage> reply,
            Version? version = null)
        {
            using var client = new HttpClient(new ReleaseFixture(reply));
            return await WindowsReleaseCheck.FindAsync(client, version ?? new Version(0, 9, 0), default);
        }
        HttpResponseMessage Json(object body) => new(HttpStatusCode.OK) {
            Content = new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json") };
        HttpResponseMessage Valid(HttpRequestMessage request)
        {
            var path = request.RequestUri!.PathAndQuery;
            calls.Add(path);
            return path switch {
                inventory => Json(new[] { older, latest }),
                tagPath => Json(Tag(source)),
                releasePath => Json(latest),
                _ => throw new Exception("unexpected release request")
            };
        }
        var found = await Check(Valid);
        Require(found?.Version == new Version(0, 10, 0) && found.SourceSha == source &&
            found.ArchiveSha256 == digest && !found.Immutable &&
            found.ReleasePage.AbsoluteUri == "https://github.com/fengie/heaven_booksite/releases/tag/v0.10.0",
            "release numeric ordering and fixed trusted page");
        Require(calls.SequenceEqual(new[] { inventory, tagPath, releasePath, tagPath }), "reconcile release and tag");
        calls.Clear();
        Require(await Check(Valid, new Version(0, 10, 0)) is null && calls.SequenceEqual(new[] { inventory }),
            "no newer preview");
        Require(await Check(Valid, new Version(1, 0, 0)) is null, "never suggest downgrade");
        var frozen = Release("0.10.0", 17, immutable: true);
        Require((await Check(request => request.RequestUri!.PathAndQuery switch {
            inventory => Json(new[] { frozen }),
            tagPath => Json(Tag(source)), releasePath => Json(frozen),
            _ => throw new Exception("unexpected request")
        }))?.Immutable == true, "immutable metadata remains a distinct observation");

        async Task Denied(Func<HttpRequestMessage, HttpResponseMessage> reply, string label)
        {
            try { await Check(reply); throw new Exception("accepted invalid release: " + label); }
            catch (InvalidDataException) { }
        }
        foreach (var invalid in new[] {
            Release("0.10.0", 17, draft: true), Release("0.10.0", 17, prerelease: false),
            Release("0.10.0", 17, revision: "main"), Release("0.10.0", 17, badDigest: true),
            Release("0.10.0", 17, extraAsset: true)
        }) await Denied(request => request.RequestUri!.PathAndQuery == inventory ? Json(new[] { invalid }) :
            throw new Exception("invalid metadata must not cause another request"), "release identity");
        await Denied(_ => Json(new[] { latest, latest }), "duplicate release");
        await Denied(request => request.RequestUri!.PathAndQuery switch {
            inventory => Json(new[] { latest }), tagPath => Json(Tag(other)),
            _ => throw new Exception("wrong tag should not advance")
        }, "tag drift");
        await Denied(request => request.RequestUri!.PathAndQuery switch {
            inventory => Json(new[] { latest }), tagPath => Json(Tag(source)),
            releasePath => Json(Release("0.10.0", 17, immutable: true)),
            _ => throw new Exception("changed release")
        }, "release moved");
        await Denied(request => request.RequestUri!.PathAndQuery switch {
            inventory => Json(new[] { latest }),
            tagPath => Json(Tag(++tagReads == 1 ? source : other)), releasePath => Json(latest),
            _ => throw new Exception("unexpected request")
        }, "tag moved during observation");
        await Denied(_ => new HttpResponseMessage(HttpStatusCode.Redirect), "redirect");
        await Denied(_ => new HttpResponseMessage(HttpStatusCode.Forbidden), "provider failure");
        await Denied(_ => new HttpResponseMessage(HttpStatusCode.OK) {
            Content = new StringContent(new string('x', 2097153)) }, "oversized response");
        var pages = 0;
        await Denied(_ => {
            var page = pages++;
            return Json(Enumerable.Range(0, 30).Select(i => Release("0.0." + (page * 30 + i), page * 30 + i + 1)).ToArray());
        }, "incomplete inventory");
        Require(pages == 8, "bounded release inventory");
        using var cancelled = new CancellationTokenSource();
        cancelled.Cancel();
        using var noRequest = new HttpClient(new ReleaseFixture(_ => throw new Exception("unexpected cancelled request")));
        try
        {
            await WindowsReleaseCheck.FindAsync(noRequest, new Version(0, 9, 0), cancelled.Token);
            throw new Exception("cancelled release check continued");
        }
        catch (OperationCanceledException) { }
    }

    private sealed class ReleaseFixture(Func<HttpRequestMessage, HttpResponseMessage> reply) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            Require(request.Method == HttpMethod.Get && request.RequestUri!.Scheme == "https" &&
                request.RequestUri.Host == "api.github.com" && request.RequestUri.Port == 443 &&
                request.RequestUri.AbsolutePath.StartsWith("/repos/fengie/heaven_booksite/", StringComparison.Ordinal),
                "fixed read-only release route");
            Require(request.Headers.Authorization is null && request.Headers.UserAgent.Count > 0,
                "public metadata request, no authorization");
            var response = reply(request);
            response.RequestMessage = request;
            return Task.FromResult(response);
        }
    }

    private static void Require(bool value, string name)
    {
        if (!value) throw new Exception("Desktop policy: " + name);
    }

    private sealed class Fixture(string repository, string sha, bool cached = false,
        bool redirect = false, bool oversized = false, bool studioPublic = false, bool studioCached = false,
        bool tlsError = false) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            if (tlsError) throw new HttpRequestException(HttpRequestError.SecureConnectionError, "Synthetic private error.");
            if (request.RequestUri!.AbsolutePath == "/studio")
            {
                var studio = new HttpResponseMessage(studioPublic ? HttpStatusCode.OK : HttpStatusCode.Unauthorized);
                studio.Headers.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoStore = !studioCached };
                return Task.FromResult(studio);
            }

            var body = request.RequestUri!.AbsolutePath == "/healthz" ? "ok\n"
                : oversized ? new string('x', 1025)
                : $$"""{"repository":"{{repository}}","sha":"{{sha}}"}""";
            var response = new HttpResponseMessage(redirect ? HttpStatusCode.Redirect : HttpStatusCode.OK)
            { Content = new StringContent(body, Encoding.UTF8) };
            response.Headers.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoStore = !cached };
            return Task.FromResult(response);
        }
    }
}
