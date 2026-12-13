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

    // Roll back only files created by this transfer whose contents still match.
    sealed class Staging(string root)
    {
        readonly Stack<(string Path, string? Digest)> created = new();
        public string Root => root;

        public void Create(string path)
        {
            Local(Path.GetDirectoryName(path)!);
            if (Path.Exists(path)) throw new IOException();
            Directory.CreateDirectory(path);
            created.Push((path, null));
        }

        public void Write(string path, Stream source, string digest)
        {
            Local(Path.GetDirectoryName(path)!);
            using var output = new FileStream(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
            try {
                source.CopyTo(output);
                output.Flush(true);
            } catch {
                // If a short write is readable, fingerprint it while we still own the handle.
                try {
                    output.Position = 0;
                    created.Push((path, Convert.ToHexString(SHA256.HashData(output))));
                } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
                throw;
            }
            created.Push((path, digest));
        }

        public void Rollback()
        {
            foreach (var (path, digest) in created) {
                try {
                    Local(Path.GetDirectoryName(path)!);
                    if (File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint)) continue;
                    if (digest == null) Directory.Delete(path, false);
                    else {
                        using (var file = File.OpenRead(path))
                            if (Convert.ToHexString(SHA256.HashData(file)) != digest) continue;
                        File.Delete(path);
                    }
                } catch (Exception e) when (e is IOException or UnauthorizedAccessException) {
                    // Leave locked files and nonempty directories private. Preserve the original error.
                }
            }
        }
    }

    static SortedDictionary<string,string> Inventory(string root, Staging? copy = null)
    {
        var entries = new SortedDictionary<string,string>(StringComparer.Ordinal);
        void Visit(string path)
        {
            if (copy != null && Path.GetFileName(path).Equals(Path.GetFileName(copy.Root), StringComparison.OrdinalIgnoreCase)) throw new IOException();
            var attrs = File.GetAttributes(path);
            if (attrs.HasFlag(FileAttributes.ReparsePoint)) throw new IOException();
            var key = Path.GetRelativePath(root, path);
            var dest = copy == null ? null : Path.Combine(copy.Root, key);
            if (attrs.HasFlag(FileAttributes.Directory)) {
                entries.Add(key, "directory");
                if (dest != null) copy!.Create(dest);
                foreach (var child in Directory.EnumerateFileSystemEntries(path)) Visit(child);
            } else {
                using var file = File.OpenRead(path);
                entries.Add(key, Convert.ToHexString(SHA256.HashData(file)));
                if (dest != null) {
                    file.Position = 0;
                    copy!.Write(dest, file, entries[key]);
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

    static void CheckManifest(string root, byte[] entries)
    {
        var path = Path.Combine(root, Manifest);
        if (File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint)) throw new IOException();
        using var file = File.OpenRead(path);
        if (file.Length != entries.Length) throw new IOException();
        var actual = new byte[entries.Length];
        file.ReadExactly(actual);
        if (!actual.AsSpan().SequenceEqual(entries)) throw new IOException();
    }

    public static int Verify(string backup)
    {
        Local(backup);
        // Reject the wrong folder before walking any potentially large library.
        if (!File.Exists(Path.Combine(backup, Manifest))) throw new IOException();
        var entries = Inventory(backup);
        CheckManifest(backup, JsonSerializer.SerializeToUtf8Bytes(entries));
        return entries.Values.Count(value => value != "directory");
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
        if (restore) Verify(source);
        var stage = new Staging(staging);
        try {
            stage.Create(staging);
            var entries = Inventory(source, stage);
            if (!entries.SequenceEqual(Inventory(staging)) || !entries.SequenceEqual(Inventory(source)))
                throw new IOException();
            var manifest = JsonSerializer.SerializeToUtf8Bytes(entries);
            if (restore) {
                CheckManifest(source, manifest);
            } else {
                var path = Path.Combine(staging, Manifest);
                using var bytes = new MemoryStream(manifest);
                stage.Write(path, bytes, Convert.ToHexString(SHA256.HashData(manifest)));
                if (!File.ReadAllBytes(path).SequenceEqual(manifest)) throw new IOException();
            }
            Directory.Move(staging, destination);
        } catch {
            stage.Rollback();
            throw;
        }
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
            if (Verify(backup) != original.Values.Count(value => value != "directory")) throw new IOException();
            var restored = Path.Combine(scratch, "restored");
            Restore(backup, restored);
            if (!original.SequenceEqual(Inventory(restored)) || Directory.Exists(Path.Combine(backup, "Browser")))
                throw new IOException();
            static void Refused(Action action) {
                try { action(); } catch (IOException) { return; }
                throw new InvalidOperationException();
            }
            // Library is copied first. A locked download must not strand that copy.
            using (File.Create(Path.Combine(restored, "Downloads", "locked-" + Guid.NewGuid().ToString("N"))))
                Refused(() => Save(restored, scratch));
            if (Directory.EnumerateFileSystemEntries(scratch, "*.partial").Any()) throw new IOException();

            var mixed = new Staging(Path.Combine(scratch, "mixed.partial"));
            mixed.Create(mixed.Root);
            var changed = Path.Combine(mixed.Root, "changed");
            using (var bytes = new MemoryStream([1]))
                mixed.Write(changed, bytes, Convert.ToHexString(SHA256.HashData(new byte[] { 1 })));
            File.WriteAllText(changed, "edited");
            var unknown = Path.Combine(mixed.Root, "unknown");
            File.WriteAllText(unknown, "keep");
            mixed.Rollback();
            if (File.ReadAllText(changed) != "edited" || File.ReadAllText(unknown) != "keep") throw new IOException();

            Refused(() => Verify(restored)); // ordinary library, no manifest
            var manifest = Path.Combine(backup, Manifest);
            var bytesBefore = File.ReadAllBytes(manifest);
            File.AppendAllText(manifest, "x");
            Refused(() => Verify(backup));
            File.WriteAllBytes(manifest, bytesBefore);
            Refused(() => Restore(backup, restored));
            Refused(() => Save(root, Path.Combine(root, "Library")));
            File.WriteAllText(Path.Combine(backup, "Downloads", "extra"), "unexpected");
            var failed = Path.Combine(scratch, "invalid");
            Refused(() => Verify(backup));
            Refused(() => Restore(backup, failed));
            var payload = Path.Combine(backup, original.First(x => x.Value != "directory").Key);
            File.Delete(Path.Combine(backup, "Downloads", "extra"));
            var contents = File.ReadAllBytes(payload);
            File.Delete(payload);
            Refused(() => Verify(backup));
            File.WriteAllBytes(payload, contents);
            Verify(backup);
            File.AppendAllText(payload, "changed");
            Refused(() => Verify(backup));
            Refused(() => Restore(backup, failed));
            if (Path.Exists(failed) || !original.SequenceEqual(Inventory(root))) throw new IOException();
        } finally { Directory.Delete(scratch, true); }
    }
}
