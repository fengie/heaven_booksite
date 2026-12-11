using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Heaven.Desktop;

// Origin, profile and first-party export policy. No host paths or credentials are shipped.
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

    internal bool TrySaveOverride(string directory)
    {
        var target = Path.Combine(directory, "origin.txt");
        var temporary = Path.Combine(directory, ".origin-" + Guid.NewGuid().ToString("N") + ".tmp");
        var owned = false;
        try
        {
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                owned = true;
                stream.Write(Encoding.UTF8.GetBytes(Origin.AbsoluteUri));
                stream.Flush(flushToDisk: true);
            }
            File.Move(temporary, target, overwrite: true);
            owned = false;
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return false;
        }
        finally
        {
            if (owned)
            {
                try { File.Delete(temporary); }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException) { }
            }
        }
    }

    public bool Allows(string input) => TryHttps(input, out var uri) &&
        string.Equals(uri.IdnHost, Origin.IdnHost, StringComparison.OrdinalIgnoreCase) &&
        uri.Port == Origin.Port;

    private const string NovelSlug = "[a-z0-9]+(?:-[a-z0-9]+)*";
    private const string VersionId = "(?:draft|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})";
    private static readonly Regex NovelEditor = new(@"^/(?:studio|account)/novels/" + NovelSlug + "$",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    private static readonly Regex ReviewQuery = new(@"^\?chapter=" + NovelSlug + "&view=alternatives&left=" +
        VersionId + "&right=" + VersionId + "&alternative=review-download$",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    private static readonly Regex SavedDraftReviewQuery = new(@"^\?chapter=" + NovelSlug + "&view=review-draft&alternative=review-download$",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    private const string EditionKey = "(?:\\.original|" + NovelSlug + ")";
    private static readonly Regex EditionReviewQuery = new(@"^\?view=editions&left=" + EditionKey +
        "&right=" + EditionKey + "&export=review$", RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);

    private static readonly Regex BulkOriginalQuery = new(@"^\?view=bulk-import-original&source=(source-(?:[1-9]|[1-9][0-9]|1[01][0-9]|12[0-8]))$",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    private static readonly Regex BulkOriginalName = new(@"^booksite-(source-(?:[1-9]|[1-9][0-9]|1[01][0-9]|12[0-8]))\.(?:txt|md|pdf|docx|epub|zip|json|bin)$",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    private static readonly Regex OwnerNovelEditor = new(@"^/studio/novels/" + NovelSlug + "$",
        RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);

    public bool AllowsStudioExport(string input, string mime, string disposition, ulong? bytes)
    {
        if (string.IsNullOrEmpty(input) || input.Length > 1024 || string.IsNullOrWhiteSpace(mime) ||
            bytes is null || !Allows(input) ||
            !ContentDispositionHeaderValue.TryParse(disposition, out var attachment) ||
            !attachment.DispositionType.Equals("attachment", StringComparison.OrdinalIgnoreCase) ||
            attachment.Parameters.Count != 1)
            return false;
        var uri = new Uri(input);
        if (uri.Fragment.Length != 0) return false;
        var mediaType = mime.Split(';', 2)[0].Trim();
        var file = attachment.FileName?.Trim('"');
        var originalQuery = BulkOriginalQuery.Match(uri.Query);
        if (originalQuery.Success && OwnerNovelEditor.IsMatch(uri.AbsolutePath))
        {
            var originalName = BulkOriginalName.Match(file ?? "");
            return mediaType.Equals("application/octet-stream", StringComparison.OrdinalIgnoreCase)
                && bytes <= 16 * 1024 * 1024 && originalName.Success
                && originalName.Groups[1].Value == originalQuery.Groups[1].Value;
        }
        if (bytes == 0) return false;
        var novel = NovelEditor.IsMatch(uri.AbsolutePath);
        return (uri.AbsolutePath == "/studio" || novel)
            && mediaType.Equals("application/json", StringComparison.OrdinalIgnoreCase)
            && bytes <= 3 * 1024 * 1024
            && (ReviewQuery.IsMatch(uri.Query) && file == "booksite-chapter-review.json"
                || SavedDraftReviewQuery.IsMatch(uri.Query) && file == "booksite-saved-draft-review.json")
            || (uri.AbsolutePath == "/studio/novels" || uri.AbsolutePath == "/account/novels")
            && EditionReviewQuery.IsMatch(uri.Query)
            && bytes <= 8 * 1024 * 1024
            && (mediaType.Equals("application/json", StringComparison.OrdinalIgnoreCase) && file == "booksite-edition-review.json"
                || mediaType.Equals("text/plain", StringComparison.OrdinalIgnoreCase) && file == "booksite-edition-review.txt")
            || novel && uri.Query == "?view=import-source"
            && mediaType.Equals("text/plain", StringComparison.OrdinalIgnoreCase)
            && file == "booksite-import-source.txt" && bytes <= 3 * 1024 * 1024
            || (uri.AbsolutePath == "/studio" || novel)
            && mediaType.Equals("text/plain", StringComparison.OrdinalIgnoreCase)
            && bytes <= 8 * 1024 * 1024
            && (uri.Query == "?view=draft-export" && file == "booksite-saved-drafts.txt"
                || uri.Query == "?view=draft-export&draftSet=current" && file == "booksite-current-drafts.txt");
    }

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
