using System.Security.Cryptography;
using System.Text;

namespace Heaven.Desktop;

// Product-neutral origin and profile policy. No host paths or credentials are shipped.
internal sealed class OriginPolicy
{
    public Uri Origin { get; }
    public string ProfileKey => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Origin.AbsoluteUri))).ToLowerInvariant();
    private OriginPolicy(Uri origin) => Origin = origin;

    public static OriginPolicy Parse(string input)
    {
        if (!TryHttps(input, out var uri) || uri.AbsolutePath != "/" ||
            uri.Query.Length != 0 || uri.Fragment.Length != 0)
            throw new ArgumentException("Enter an HTTPS origin only (no credentials, path, query or fragment).");
        // Reject path normalization such as /../ rather than silently rewriting input.
        var authorityStart = input.IndexOf("://", StringComparison.Ordinal) + 3;
        var slash = input.IndexOf('/', authorityStart);
        if (slash >= 0 && input[slash..] != "/")
            throw new ArgumentException("Enter an HTTPS origin only.");
        return new OriginPolicy(new Uri(uri.GetLeftPart(UriPartial.Authority) + "/"));
    }

    // A previously selected recovery origin wins. An invalid saved origin must
    // not silently redirect the user's authenticated session to another server.
    public static OriginPolicy? SelectStartupOrigin(string? savedOrigin, string? releaseOrigin)
    {
        var selected = savedOrigin ?? releaseOrigin;
        return selected is null ? null : Parse(selected);
    }

    public bool Allows(string input) => TryHttps(input, out var uri) &&
        string.Equals(uri.IdnHost, Origin.IdnHost, StringComparison.OrdinalIgnoreCase) &&
        uri.Port == Origin.Port;

    public static bool IsExternalHttps(string input) => TryHttps(input, out _);

    private static bool TryHttps(string input, out Uri uri)
    {
        uri = null!;
        if (string.IsNullOrEmpty(input) || input.Any(c => char.IsControl(c) || char.IsWhiteSpace(c)) ||
            input.Contains('\\') || !Uri.TryCreate(input, UriKind.Absolute, out var parsed) ||
            !parsed.IsWellFormedOriginalString() || parsed.Scheme != Uri.UriSchemeHttps ||
            parsed.UserInfo.Length != 0 || string.IsNullOrEmpty(parsed.Host))
            return false;
        uri = parsed;
        return true;
    }
}
