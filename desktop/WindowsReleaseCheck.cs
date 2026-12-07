using System.Globalization;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Heaven.Desktop;

// Metadata is a discovery result, not a signature, installation receipt, or
// permission to execute an archive. Never use provider-supplied navigation URLs.
internal sealed record WindowsReleaseObservation(Version Version, string SourceSha, bool Immutable,
    long ReleaseId, string PublishedAt, long ArchiveId, long ArchiveBytes, string ArchiveSha256,
    long ChecksumsId, long ChecksumsBytes, string ChecksumsSha256)
{
    public Uri ReleasePage => new("https://github.com/fengie/heaven_booksite/releases/tag/v" + Version.ToString(3));
}

internal static partial class WindowsReleaseCheck
{
    private const string Root = "https://api.github.com/repos/fengie/heaven_booksite/";
    private const int PageSize = 30, MaxPages = 8, MaxResponseBytes = 2 * 1024 * 1024;
    private const long MaxArchiveBytes = 256L * 1024 * 1024;
    [GeneratedRegex(@"\Av(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\z", RegexOptions.CultureInvariant)]
    private static partial Regex VersionTag();
    [GeneratedRegex(@"\A[a-f0-9]{40}\z", RegexOptions.CultureInvariant)]
    private static partial Regex SourceIdentity();
    [GeneratedRegex(@"\Asha256:[a-f0-9]{64}\z", RegexOptions.CultureInvariant)]
    private static partial Regex AssetDigest();

    private static void Require(bool condition)
    {
        if (!condition) throw new InvalidDataException("Release metadata could not be verified.");
    }

    internal static HttpClient CreatePublicClient() => new(new HttpClientHandler {
        AllowAutoRedirect = false, UseCookies = false, UseDefaultCredentials = false,
        Credentials = null, DefaultProxyCredentials = null, AutomaticDecompression = DecompressionMethods.None
    }) { Timeout = Timeout.InfiniteTimeSpan };

    public static async Task<WindowsReleaseObservation?> FindAsync(Version installedVersion, CancellationToken token)
    {
        using var client = CreatePublicClient();
        return await FindAsync(client, installedVersion, token);
    }

    // Explicit release verification uses the same canonical identity parser as
    // discovery. This is not automatic version selection or activation.
    internal static async Task<WindowsReleaseObservation> ObserveVersionAsync(HttpClient client, Version version, CancellationToken token)
    {
        Require(version.Build >= 0 && version.Revision == -1 &&
            version.Major <= 999999999 && version.Minor <= 999999999 && version.Build <= 999999999);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(20));
        var ct = deadline.Token;
        ct.ThrowIfCancellationRequested();
        var tag = "v" + version.ToString(3);
        var route = "git/ref/tags/" + tag;
        var firstSource = await ReadTagSourceAsync(client, route, tag, ct);
        using var release = await ReadAsync(client, "releases/tags/" + tag, ct);
        var observation = ReadIdentity(release.RootElement, version);
        Require(observation.SourceSha == firstSource);
        await CheckTagAsync(client, route, tag, firstSource, ct);
        ct.ThrowIfCancellationRequested();
        return observation;
    }

    internal static async Task<WindowsReleaseObservation?> FindAsync(HttpClient client, Version installedVersion, CancellationToken token)
    {
        Require(installedVersion.Build >= 0 && installedVersion.Revision is -1 or 0);
        var current = new Version(installedVersion.Major, installedVersion.Minor, installedVersion.Build);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(20));
        var ct = deadline.Token;
        ct.ThrowIfCancellationRequested();

        // /releases/latest omits the existing prerelease channel. Walk a complete,
        // bounded inventory; compare numeric versions rather than publication dates.
        var ids = new HashSet<long>();
        var tags = new HashSet<string>(StringComparer.Ordinal);
        WindowsReleaseObservation? newest = null;
        bool complete = false;
        for (var page = 1; page <= MaxPages; page++)
        {
            using var inventory = await ReadAsync(client, $"releases?per_page={PageSize}&page={page}", ct);
            var rows = inventory.RootElement;
            Require(rows.ValueKind == JsonValueKind.Array && rows.GetArrayLength() <= PageSize);
            foreach (var row in rows.EnumerateArray())
            {
                RequireObject(row);
                var id = Positive(row, "id");
                var tag = String(row, "tag_name");
                Require(tag.Length is > 0 and <= 256 && ids.Add(id) && tags.Add(tag));
                var match = VersionTag().Match(tag);
                if (!match.Success) continue; // Other repository release channels.
                var version = new Version(int.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture),
                    int.Parse(match.Groups[2].Value, CultureInfo.InvariantCulture),
                    int.Parse(match.Groups[3].Value, CultureInfo.InvariantCulture));
                if (version.CompareTo(current) <= 0) continue;
                // Do not hide an invalid newer canonical release behind an older
                // apparently usable preview.
                var candidate = ReadIdentity(row, version);
                if (newest is null || version.CompareTo(newest.Version) > 0) newest = candidate;
            }
            if (rows.GetArrayLength() < PageSize) { complete = true; break; }
        }
        Require(complete);
        if (newest is null) return null;

        var selectedTag = "v" + newest.Version.ToString(3);
        var tagRoute = "git/ref/tags/" + selectedTag;
        await CheckTagAsync(client, tagRoute, selectedTag, newest.SourceSha, ct);
        using (var observed = await ReadAsync(client, "releases/tags/" + selectedTag, ct))
            Require(ReadIdentity(observed.RootElement, newest.Version) == newest);
        await CheckTagAsync(client, tagRoute, selectedTag, newest.SourceSha, ct);
        ct.ThrowIfCancellationRequested();
        return newest;
    }

    private static async Task CheckTagAsync(HttpClient client, string route, string tag, string source, CancellationToken token)
    {
        Require(await ReadTagSourceAsync(client, route, tag, token) == source);
    }

    private static async Task<string> ReadTagSourceAsync(HttpClient client, string route, string tag, CancellationToken token)
    {
        using var response = await ReadAsync(client, route, token);
        var row = response.RootElement;
        RequireObject(row);
        Require(String(row, "ref") == "refs/tags/" + tag);
        var target = Property(row, "object");
        RequireObject(target);
        var source = String(target, "sha");
        Require(String(target, "type") == "commit" && SourceIdentity().IsMatch(source));
        return source;
    }

    private sealed record Asset(long Id, long Size, string Digest);

    private static WindowsReleaseObservation ReadIdentity(JsonElement row, Version version)
    {
        RequireObject(row);
        var tag = "v" + version.ToString(3);
        var id = Positive(row, "id");
        Require(String(row, "tag_name") == tag && !Boolean(row, "draft") && Boolean(row, "prerelease"));
        var source = String(row, "target_commitish");
        var date = String(row, "published_at");
        Require(SourceIdentity().IsMatch(source) &&
            DateTimeOffset.TryParseExact(date, "yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal, out _));
        var immutable = Boolean(row, "immutable");
        var name = "HeavenBooksite-" + tag + "-win-x64.zip";
        var assets = Property(row, "assets");
        Require(assets.ValueKind == JsonValueKind.Array && assets.GetArrayLength() == 2);
        Asset? zip = null, sums = null;
        foreach (var asset in assets.EnumerateArray())
        {
            RequireObject(asset);
            var assetName = String(asset, "name");
            var size = Positive(asset, "size");
            var digest = String(asset, "digest");
            Require(String(asset, "state") == "uploaded" && AssetDigest().IsMatch(digest));
            var identity = new Asset(Positive(asset, "id"), size, digest[7..]);
            if (assetName == name && zip is null && size <= MaxArchiveBytes) zip = identity;
            else if (assetName == "SHA256SUMS.txt" && sums is null && size <= 256) sums = identity;
            else throw new InvalidDataException("Unexpected release asset.");
        }
        if (zip is null || sums is null) throw new InvalidDataException("Release assets missing.");
        var expectedSums = Encoding.ASCII.GetBytes(zip.Digest + "  " + name + "\n");
        Require(zip.Id != sums.Id && sums.Size == expectedSums.Length &&
            sums.Digest == Convert.ToHexString(SHA256.HashData(expectedSums)).ToLowerInvariant());
        return new WindowsReleaseObservation(version, source, immutable, id, date, zip.Id, zip.Size, zip.Digest,
            sums.Id, sums.Size, sums.Digest);
    }

    private static void RequireObject(JsonElement row)
    {
        Require(row.ValueKind == JsonValueKind.Object);
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var property in row.EnumerateObject())
            Require(names.Add(property.Name));
    }

    private static JsonElement Property(JsonElement row, string name)
    {
        if (!row.TryGetProperty(name, out var value)) throw new InvalidDataException("Release field missing.");
        return value;
    }

    private static string String(JsonElement row, string name)
    {
        var value = Property(row, name);
        if (value.ValueKind != JsonValueKind.String) throw new InvalidDataException("Invalid release field.");
        return value.GetString()!;
    }

    private static long Positive(JsonElement row, string name)
    {
        var value = Property(row, name);
        if (value.ValueKind != JsonValueKind.Number || !value.TryGetInt64(out var number) || number <= 0)
            throw new InvalidDataException("Invalid release number.");
        return number;
    }

    private static bool Boolean(JsonElement row, string name)
    {
        var value = Property(row, name);
        Require(value.ValueKind is JsonValueKind.True or JsonValueKind.False);
        return value.GetBoolean();
    }

    private static async Task<JsonDocument> ReadAsync(HttpClient client, string route, CancellationToken token)
    {
        var uri = new Uri(Root + route);
        using var request = new HttpRequestMessage(HttpMethod.Get, uri);
        request.Headers.UserAgent.ParseAdd("HeavenBooksite-Desktop/1.0");
        request.Headers.Accept.ParseAdd("application/vnd.github+json");
        request.Headers.Add("X-GitHub-Api-Version", "2022-11-28");
        request.Headers.CacheControl = new System.Net.Http.Headers.CacheControlHeaderValue { NoCache = true };
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, token);
        Require(response.StatusCode == HttpStatusCode.OK && response.RequestMessage?.RequestUri == uri &&
            response.Content.Headers.ContentLength is not > MaxResponseBytes);
        await using var stream = await response.Content.ReadAsStreamAsync(token);
        using var bytes = new MemoryStream();
        var buffer = new byte[16384];
        while (true)
        {
            var read = await stream.ReadAsync(buffer.AsMemory(), token);
            if (read == 0) break;
            Require(read <= MaxResponseBytes - bytes.Length);
            bytes.Write(buffer, 0, read);
        }
        try { return JsonDocument.Parse(bytes.ToArray(), new JsonDocumentOptions { MaxDepth = 32 }); }
        catch (JsonException) { throw new InvalidDataException("Invalid release response."); }
    }
}
