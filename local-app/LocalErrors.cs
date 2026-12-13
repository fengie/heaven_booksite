using System.Text.Json;

internal enum BooksiteAction
{
    FindArchives, Archive, Reopen, Restore, Compare, Backup, Start, Service,
    Preview, Online, Import, Download, EditorCheck, Storage, LocalRequest
}

internal static class LocalErrors
{
    internal const int Limit = 1024 * 1024;
    internal static string Folder => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Heaven", "BooksiteLogs");

    // No message, exception text, stack, URL, path or user-provided value enters the record.
    internal static string Record(string directory, BooksiteAction action, Exception? cause = null, int? status = null)
    {
        var id = Guid.NewGuid().ToString("N")[..12];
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
                error = cause?.GetType().Name, code = cause?.HResult.ToString("X8")
            });
            File.AppendAllText(path, line + "\n");
            return $"Reference {id}\nLog: {path}";
        } catch (Exception) {
            return $"Reference {id}\nERROR: The local error log could not be written. Check disk space and permissions.";
        }
    }
}
