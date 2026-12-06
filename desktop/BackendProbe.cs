using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;

namespace Heaven.Desktop;

internal static class BackendProbe
{
    private static readonly HttpClient Client = new(new HttpClientHandler
    {
        AllowAutoRedirect = false, UseCookies = false, UseDefaultCredentials = false
    }) { Timeout = TimeSpan.FromSeconds(8) };

    public static Task<string> ReadAsync(OriginPolicy origin, string repository, CancellationToken token) =>
        ReadAsync(Client, origin, repository, token);

    internal static async Task<string> ReadAsync(HttpClient client, OriginPolicy origin, string repository, CancellationToken token)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(8));
        var health = await ReadSmall(client, new Uri(origin.Origin, "/healthz"), deadline.Token);
        if (health != "ok\n") throw new InvalidDataException("Backend health is not OK.");
        var json = await ReadSmall(client, new Uri(origin.Origin, "/version.json"), deadline.Token);
        try
        {
            using var version = JsonDocument.Parse(json);
            if (!version.RootElement.TryGetProperty("repository", out var repo) ||
                repo.ValueKind != JsonValueKind.String || repo.GetString() != repository ||
                !version.RootElement.TryGetProperty("sha", out var sha) ||
                sha.ValueKind != JsonValueKind.String || sha.GetString() is not { Length: 40 } revision ||
                !revision.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f'))
                throw new InvalidDataException("Unexpected backend identity.");
            return revision;
        }
        catch (JsonException) { throw new InvalidDataException("Invalid backend metadata."); }
        catch (InvalidOperationException) { throw new InvalidDataException("Invalid backend metadata."); }
    }

    private static async Task<string> ReadSmall(HttpClient client, Uri uri, CancellationToken token)
    {
        using var response = await client.GetAsync(uri, HttpCompletionOption.ResponseHeadersRead, token);
        if (response.StatusCode != HttpStatusCode.OK || response.Headers.CacheControl?.NoStore != true ||
            response.Content.Headers.ContentLength > 1024)
            throw new InvalidDataException("Unverified backend response.");
        using var stream = await response.Content.ReadAsStreamAsync(token);
        var bytes = new byte[1025];
        var length = 0;
        while (length < bytes.Length)
        {
            int read = await stream.ReadAsync(bytes.AsMemory(length), token);
            if (read == 0) break;
            length += read;
        }
        if (length > 1024) throw new InvalidDataException("Backend metadata too large.");
        return new UTF8Encoding(false, true).GetString(bytes, 0, length);
    }
}
