using System.Text.Json;

internal enum BooksiteAction
{
    FindArchives, Archive, Reopen, Restore, Compare, Backup, Start, Service,
    Preview, Online, Import, Download, EditorCheck, Storage, LocalRequest, DriveSignIn, Navigation, OfflineRead, VideoProcessing
}

internal static class LocalErrors
{
    internal const int Limit = 1024 * 1024;
    internal static string Folder => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Heaven", "BooksiteLogs");

    internal static (BooksiteAction Action, string Advice) LocalResponse(string path, int status) =>
        path.StartsWith("/novels/~", StringComparison.Ordinal) && status is 500 or 503
            ? (BooksiteAction.OfflineRead, status == 503
                ? "Offline copy unavailable. Close other apps using the file and check folder access, then retry."
                : "Could not open this offline copy. Check storage and open the same edition again to repair it.")
        : path == "/local" && status == 503
            ? (BooksiteAction.OfflineRead, "Downloads unavailable. Restore the Downloads folder or check access, then retry. Writing is still available.")
        : path == "/local/drive" && status == 503
            ? (BooksiteAction.DriveSignIn, "Local Drive sign-in could not start. Return to Drive and retry. If this continues, restart Booksite and check local connection permissions.")
            : (BooksiteAction.LocalRequest, $"The local service returned HTTP {status}. Keep unsaved work open and check storage before retrying.");

    internal static (string Advice, string Detail) RecordResponse(string directory, string path, int status, string? marker)
    {
        if (path == "/studio/profile/posts" && status == 502 && marker is { Length: < 64 }) {
            var match = System.Text.RegularExpressions.Regex.Match(marker,
                @"\Avideo-rejected:(missing|storage|interrupted|encoder):([a-f0-9]{12})\z");
            if (match.Success) {
                var reason = match.Groups[1].Value;
                var advice = reason switch {
                    "missing" => "Extract the full Booksite ZIP before retrying.",
                    "storage" => "Check free space and folder permissions before retrying.",
                    "interrupted" => "Try a shorter clip or reduce the resolution.",
                    _ => "Check that the video plays and try exporting it again."
                };
                return ("Video processing failed. Nothing was posted. " + advice,
                    Write(directory, BooksiteAction.VideoProcessing, null, status, match.Groups[2].Value, reason));
            }
        }
        var failure = LocalResponse(path, status);
        return (failure.Advice, Record(directory, failure.Action, status: status));
    }

    // No message, exception text, stack, URL, path or user-provided value enters the record.
    internal static string Record(string directory, BooksiteAction action, Exception? cause = null, int? status = null) =>
        Write(directory, action, cause, status, Guid.NewGuid().ToString("N")[..12], null);

    private static string Write(string directory, BooksiteAction action, Exception? cause, int? status, string id, string? reason)
    {
        try {
            Directory.CreateDirectory(directory);
            for (var dir = new DirectoryInfo(directory); dir != null; dir = dir.Parent)
                if (dir.Attributes.HasFlag(FileAttributes.ReparsePoint)) throw new IOException();
            var path = Path.Combine(directory, "errors.jsonl");
            var file = new FileInfo(path);
            if (file.LinkTarget != null || (file.Exists && file.Attributes.HasFlag(FileAttributes.ReparsePoint)))
                throw new IOException();
            if (file.Exists && file.Length >= Limit) File.Move(path, path + ".1", true);
            var line = JsonSerializer.Serialize(new {
                utc = DateTimeOffset.UtcNow, id, action = action.ToString(), status,
                error = reason ?? cause?.GetType().Name, code = cause?.HResult.ToString("X8")
            });
            File.AppendAllText(path, line + "\n");
            return $"Reference {id}\nLog: {path}";
        } catch (Exception) {
            return $"Reference {id}\nERROR: The local error log could not be written. Check disk space and permissions.";
        }
    }
}
