using System.Security.Cryptography;
using System.Text.Json;

internal static class LibraryBackup
{
    const string Manifest = "booksite-v1.json";

    // Enumerate the actual tree. Never resolve a path supplied by a manifest.
    static void Local(string path)
    {
        var dir = new DirectoryInfo(path);
        if (dir.FullName.StartsWith(@"\\") ||
            new DriveInfo(dir.Root.FullName).DriveType is not (DriveType.Fixed or DriveType.Removable))
            throw new IOException();
        for (; dir != null; dir = dir.Parent)
            if (!dir.Exists || dir.Attributes.HasFlag(FileAttributes.ReparsePoint)) throw new IOException();
    }

    static SortedDictionary<string,string> Inventory(string root, string? copy = null)
    {
        var entries = new SortedDictionary<string,string>(StringComparer.Ordinal);
        void Visit(string path)
        {
            if (copy != null && Path.GetFileName(path).Equals(Path.GetFileName(copy), StringComparison.OrdinalIgnoreCase)) throw new IOException();
            var attrs = File.GetAttributes(path);
            if (attrs.HasFlag(FileAttributes.ReparsePoint)) throw new IOException();
            var key = Path.GetRelativePath(root, path);
            var dest = copy == null ? null : Path.Combine(copy, key);
            if (attrs.HasFlag(FileAttributes.Directory)) {
                entries.Add(key, "directory");
                if (dest != null) Directory.CreateDirectory(dest);
                foreach (var child in Directory.EnumerateFileSystemEntries(path)) Visit(child);
            } else {
                using var file = File.OpenRead(path);
                entries.Add(key, Convert.ToHexString(SHA256.HashData(file)));
                if (dest != null) {
                    file.Position = 0;
                    using var target = new FileStream(dest, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                    file.CopyTo(target);
                    target.Flush(true);
                }
            }
        }
        foreach (var folder in new[] { "Library", "Downloads" }) {
            var path = Path.Combine(root, folder);
            if (!Directory.Exists(path)) throw new IOException();
            Visit(path);
        }
        return entries;
    }

    static void Transfer(string source, string destination, bool restore)
    {
        var parent = Directory.GetParent(destination)!.FullName;
        Local(source);
        Local(parent);
        if (Path.Exists(destination) || Path.GetFullPath(destination).StartsWith(
            Path.TrimEndingDirectorySeparator(Path.GetFullPath(source)) + Path.DirectorySeparatorChar,
            StringComparison.OrdinalIgnoreCase)) throw new IOException();
        var staging = destination + "." + Guid.NewGuid().ToString("N") + ".partial";
        var expected = Path.Combine(source, Manifest);
        if (restore && File.GetAttributes(expected).HasFlag(FileAttributes.ReparsePoint)) throw new IOException();
        if (restore && !File.ReadAllBytes(expected).SequenceEqual(JsonSerializer.SerializeToUtf8Bytes(Inventory(source))))
            throw new IOException();
        Directory.CreateDirectory(staging);
        var entries = Inventory(source, staging);
        if (!entries.SequenceEqual(Inventory(staging)) || !entries.SequenceEqual(Inventory(source)))
            throw new IOException();
        var manifest = JsonSerializer.SerializeToUtf8Bytes(entries);
        if (restore) {
            if (!File.ReadAllBytes(expected).SequenceEqual(manifest)) throw new IOException();
        } else {
            var path = Path.Combine(staging, Manifest);
            using (var output = new FileStream(path, FileMode.CreateNew)) {
                output.Write(manifest);
                output.Flush(true);
            }
            if (!File.ReadAllBytes(path).SequenceEqual(manifest)) throw new IOException();
        }
        Directory.Move(staging, destination);
    }

    public static string Save(string root, string parent)
    {
        var path = Path.Combine(parent, $"Booksite-{DateTime.Now:yyyyMMdd-HHmmss}-{Guid.NewGuid():N}");
        Transfer(root, path, false);
        return path;
    }

    public static void Restore(string backup, string root) => Transfer(backup, root, true);

    public static void SelfTest(string root)
    {
        var scratch = Directory.CreateTempSubdirectory("booksite-backup-").FullName;
        try {
            var original = Inventory(root);
            if (!original.Any(x => x.Value != "directory")) throw new IOException();
            var backup = Save(root, scratch);
            var restored = Path.Combine(scratch, "restored");
            Restore(backup, restored);
            if (!original.SequenceEqual(Inventory(restored)) || Directory.Exists(Path.Combine(backup, "Browser")))
                throw new IOException();
            static void Refused(Action action) {
                try { action(); } catch (IOException) { return; }
                throw new InvalidOperationException();
            }
            Refused(() => Restore(backup, restored));
            Refused(() => Save(root, Path.Combine(root, "Library")));
            File.WriteAllText(Path.Combine(backup, "Downloads", "extra"), "unexpected");
            var failed = Path.Combine(scratch, "invalid");
            Refused(() => Restore(backup, failed));
            var payload = Path.Combine(backup, original.First(x => x.Value != "directory").Key);
            File.Delete(Path.Combine(backup, "Downloads", "extra"));
            File.AppendAllText(payload, "changed");
            Refused(() => Restore(backup, failed));
            if (Path.Exists(failed) || !original.SequenceEqual(Inventory(root))) throw new IOException();
        } finally { Directory.Delete(scratch, true); }
    }
}
