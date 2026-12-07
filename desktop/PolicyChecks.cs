using System.Net;
using System.Net.Http;
using System.Text;

namespace Heaven.Desktop;

internal static class PolicyChecks
{
    public static async Task RunAsync()
    {
        const string releaseOrigin = "https://release.example.test";
        const string savedOrigin = "https://recovery.example.test:14443";
        Require(OriginPolicy.SelectStartupOrigin(null, null) is null, "unconfigured first launch");
        Require(OriginPolicy.SelectStartupOrigin(null, releaseOrigin)?.Origin.AbsoluteUri ==
            releaseOrigin + "/", "release-configured first launch");
        Require(OriginPolicy.SelectStartupOrigin(savedOrigin, releaseOrigin)?.Origin.AbsoluteUri ==
            savedOrigin + "/", "explicit override takes precedence");
        Require(OriginPolicy.SelectStartupOrigin(savedOrigin, null)?.Origin.AbsoluteUri ==
            savedOrigin + "/", "existing saved origin remains supported");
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
        var sha = new string('a', 40);
        using var valid = new HttpClient(new Fixture("fengie/heaven_booksite", sha));
        Require(await BackendProbe.ReadAsync(valid, origin, "fengie/heaven_booksite", default) == sha, "revision");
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

    private static void Require(bool value, string name)
    {
        if (!value) throw new Exception("Desktop policy: " + name);
    }

    private sealed class Fixture(string repository, string sha, bool cached = false,
        bool redirect = false, bool oversized = false) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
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
