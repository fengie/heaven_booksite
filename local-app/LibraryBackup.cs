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

    static SortedDictionary<string,string> Inventory(string root, Staging? copy = null, bool live = false)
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
                // The open editor may atomically replace a file. Don't hold up a save.
                // Preserve the exclusive writer checks for backup and restore.
                var before = live ? new FileInfo(path) : null;
                var modified = before?.LastWriteTimeUtc;
                using var file = live
                    ? File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)
                    : File.OpenRead(path);
                entries.Add(key, Convert.ToHexString(SHA256.HashData(file)));
                if (live) {
                    var after = new FileInfo(path);
                    if (!after.Exists || after.Attributes.HasFlag(FileAttributes.ReparsePoint) ||
                        after.LastWriteTimeUtc != modified || after.Length != before!.Length)
                        throw new IOException("File changed during comparison.");
                }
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

    static SortedDictionary<string,string> VerifiedInventory(string backup)
    {
        Local(backup);
        // Reject the wrong folder before walking any potentially large library.
        if (!File.Exists(Path.Combine(backup, Manifest))) throw new IOException();
        var entries = Inventory(backup);
        CheckManifest(backup, JsonSerializer.SerializeToUtf8Bytes(entries));
        return entries;
    }

    public static int Verify(string backup) => VerifiedInventory(backup).Values.Count(value => value != "directory");

    public sealed record Comparison(int VerifiedFiles, int CurrentOnly, int Changed, int BackupOnly, bool FoldersDiffer)
    {
        public bool Matches => CurrentOnly == 0 && Changed == 0 && BackupOnly == 0 && !FoldersDiffer;

        public string Message()
        {
            var detail = Matches
                ? "Saved Library and Downloads matched during this check."
                : $"Current files missing from backup: {CurrentOnly:N0}\n" +
                  $"Files with different contents: {Changed:N0}\n" +
                  $"Files only in backup: {BackupOnly:N0}\n" +
                  (FoldersDiffer ? "Folder layouts differ.\n" : "") +
                  "\nKeep the current library. Save your edits and make a new backup before restoring.";
            return $"Backup intact ({VerifiedFiles:N0} {(VerifiedFiles == 1 ? "file" : "files")}).\n\n{detail}\n\n" +
                "Unsaved edits are not checked. Only restore backups you trust.";
        }
    }

    public sealed class CurrentLibraryUnavailable(Exception cause) : IOException("Cannot compare saved files.", cause);

    public static Comparison Compare(string backup, string root)
    {
        var saved = VerifiedInventory(backup);
        SortedDictionary<string,string> current;
        try {
            Local(root);
            current = Inventory(root, live: true);
        } catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException) {
            throw new CurrentLibraryUnavailable(e);
        }
        static bool IsFile(SortedDictionary<string,string> entries, string key) =>
            entries.TryGetValue(key, out var value) && value != "directory";
        int changed = 0, currentOnly = 0, backupOnly = 0;
        foreach (var (key, value) in current) {
            if (value == "directory") continue;
            if (!IsFile(saved, key)) currentOnly++;
            else if (saved[key] != value) changed++;
        }
        foreach (var (key, value) in saved)
            if (value != "directory" && !IsFile(current, key)) backupOnly++;
        static IEnumerable<string> Folders(SortedDictionary<string,string> entries) =>
            entries.Where(entry => entry.Value == "directory").Select(entry => entry.Key);
        return new Comparison(saved.Values.Count(value => value != "directory"),
            currentOnly, changed, backupOnly, !Folders(saved).SequenceEqual(Folders(current)));
    }

    static void Transfer(string source, string destination, bool restore, bool recovery = false)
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
                if (recovery) {
                    using var marker = new MemoryStream(RecoveryVersion);
                    stage.Write(Path.Combine(staging, RecoveryMarker), marker,
                        Convert.ToHexString(SHA256.HashData(RecoveryVersion)));
                }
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

    // One private sibling per device. A new restore never writes into an existing copy.
    public static string RecoveryPath(string home) =>
        Path.TrimEndingDirectorySeparator(Path.GetFullPath(home)) + ".recovery";

    public static string RestoreCopy(string backup, string home)
    {
        Local(home);
        var destination = RecoveryPath(home);
        Transfer(backup, destination, restore: true, recovery: true);
        return destination;
    }

    // A format marker distinguishes a completed restore from a stray folder.
    // This is a mutable local workspace, not a verified backup or a trust token.
    const string RecoveryMarker = ".booksite-recovery";
    static readonly byte[] RecoveryVersion = "Booksite recovery v1"u8.ToArray();

    public static string ResumeCopy(string home)
    {
        Local(home);
        var path = RecoveryPath(home);
        Local(path);
        Local(Path.Combine(path, "Library"));
        Local(Path.Combine(path, "Downloads"));
        var marker = new FileInfo(Path.Combine(path, RecoveryMarker));
        if (!marker.Exists || marker.Attributes.HasFlag(FileAttributes.ReparsePoint) ||
            marker.Length != RecoveryVersion.Length || !File.ReadAllBytes(marker.FullName).SequenceEqual(RecoveryVersion))
            throw new IOException();

        // Include the browser profile and hidden entries. Check each directory
        // before descending, without reading the manuscript or hashing media.
        var pending = new Stack<DirectoryInfo>();
        pending.Push(new DirectoryInfo(path));
        while (pending.TryPop(out var folder)) {
            foreach (var item in folder.EnumerateFileSystemInfos()) {
                if (item.Attributes.HasFlag(FileAttributes.ReparsePoint)) throw new IOException();
                if (item is DirectoryInfo child) pending.Push(child);
            }
        }
        return path;
    }

    // Discovery only. A matching name and marker never replace Transfer's full verification.
    public static string[] Archives(string home, out int skipped)
    {
        int failed = 0;
        var prefix = RecoveryPath(home) + "-";
        var parent = Path.GetDirectoryName(prefix)!;
        Local(parent);
        var result = Directory.EnumerateDirectories(parent)
            .Where(path => path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            .Where(path => {
                var suffix = path.AsSpan(prefix.Length);
                if (suffix.Length != 48 || suffix[15] != '-' ||
                    !DateTime.TryParseExact(suffix[..15], "yyyyMMdd-HHmmss",
                        System.Globalization.CultureInfo.InvariantCulture,
                        System.Globalization.DateTimeStyles.None, out _) ||
                    !Guid.TryParseExact(suffix[16..], "N", out _)) return false;
                try {
                    Local(path);
                    var manifest = new FileInfo(Path.Combine(path, Manifest));
                    var marker = new FileInfo(Path.Combine(path, RecoveryMarker));
                    bool valid = manifest.Exists && !manifest.Attributes.HasFlag(FileAttributes.ReparsePoint) &&
                        marker.Exists && !marker.Attributes.HasFlag(FileAttributes.ReparsePoint) &&
                        marker.Length == RecoveryVersion.Length &&
                        File.ReadAllBytes(marker.FullName).SequenceEqual(RecoveryVersion);
                    if (!valid) failed++;
                    return valid;
                } catch (Exception e) when (e is IOException or UnauthorizedAccessException) {
                    failed++;
                    return false;
                }
            })
            .OrderDescending(StringComparer.OrdinalIgnoreCase).ToArray();
        skipped = failed;
        return result;
    }

    public static string ArchiveCopy(string home)
    {
        var path = ResumeCopy(home);
        var archive = path + $"-{DateTime.Now:yyyyMMdd-HHmmss}-{Guid.NewGuid():N}";
        var manifest = Path.Combine(path, Manifest);
        var stage = new Staging(path);
        try {
            // A crash after writing the manifest can leave a valid backup in
            // the original slot. Revalidate it, never replace existing bytes.
            if (!Path.Exists(manifest)) {
                var bytes = JsonSerializer.SerializeToUtf8Bytes(Inventory(path));
                using var stream = new MemoryStream(bytes);
                stage.Write(manifest, stream, Convert.ToHexString(SHA256.HashData(bytes)));
            }
            Verify(path);
            // Same parent, no copy/delete fallback. A busy browser may refuse
            // the rename, in which case the whole workspace stays together.
            Directory.Move(path, archive);
            return archive;
        } catch {
            stage.Rollback();
            throw;
        }
    }

    public static void SelfTest(string root)
    {
        var scratch = Directory.CreateTempSubdirectory("booksite-backup-").FullName;
        try {
            var original = Inventory(root);
            if (!original.Any(x => x.Value != "directory")) throw new IOException();
            var backup = Save(root, scratch);
            if (Verify(backup) != original.Values.Count(value => value != "directory")) throw new IOException();
            if (!Compare(backup, root).Matches) throw new IOException();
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
            // The retained download is newer than the still-valid backup.
            var difference = Compare(backup, restored);
            if (difference is not { CurrentOnly: 1, Changed: 0, BackupOnly: 0, Matches: false } ||
                !difference.Message().Contains("new backup")) throw new IOException();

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
