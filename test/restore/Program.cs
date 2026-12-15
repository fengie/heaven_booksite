// Only built in the disposable Windows test directory. Never packaged.
var backup = LibraryBackup.Save(args[0], args[1]);
// Compare without mutating the author's files. Exercise differences on a
// disposable restored copy and then use the untouched backup for the real replay.
var same = LibraryBackup.Compare(backup, args[0]);
if (!same.Matches || same.VerifiedFiles == 0 || !same.Message().Contains("matched during this check"))
    throw new InvalidOperationException("Expected a current backup.");
var probe = Path.Combine(args[1], "comparison");
LibraryBackup.Restore(backup, probe);
var draft = Path.Combine(probe, "Library", "private-comparison-name");
var download = Path.Combine(probe, "Downloads", "private-download-name");
File.WriteAllText(draft, "first");
File.WriteAllText(download, "original");
var snapshot = LibraryBackup.Save(probe, args[1]);
var modified = File.GetLastWriteTimeUtc(draft);
File.WriteAllText(draft, "later");
File.SetLastWriteTimeUtc(draft, modified);
File.Delete(download);
var extra = Path.Combine(probe, "Downloads", "extra.booksite");
File.WriteAllText(extra, "new");
var delta = LibraryBackup.Compare(snapshot, probe);
if (delta.Matches || delta.CurrentOnly != 1 || delta.Changed != 1 || delta.BackupOnly != 1 ||
    delta.FoldersDiffer || delta.Message().Contains("private-") || !delta.Message().Contains("new backup"))
    throw new InvalidOperationException("Incorrect backup difference.");
using (File.Open(extra, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) {
    try {
        LibraryBackup.Compare(snapshot, probe);
        throw new InvalidOperationException("Unreadable live file reported as checked.");
    } catch (LibraryBackup.CurrentLibraryUnavailable) { }
}
if (File.ReadAllText(draft) != "later" || File.Exists(download) ||
    File.ReadAllText(Path.Combine(snapshot, "Library", "private-comparison-name")) != "first")
    throw new InvalidOperationException("Comparison changed saved data.");
var updated = LibraryBackup.Save(probe, args[1]);
Directory.CreateDirectory(Path.Combine(probe, "Browser"));
File.WriteAllText(Path.Combine(probe, "Browser", "preferences"), "excluded");
if (!LibraryBackup.Compare(updated, probe).Matches) throw new InvalidOperationException("New backup mismatch.");
Directory.CreateDirectory(Path.Combine(probe, "Downloads", "empty"));
if (LibraryBackup.Compare(updated, probe) is not { FoldersDiffer: true, Matches: false })
    throw new InvalidOperationException("Empty folder change missed.");
File.AppendAllText(Path.Combine(snapshot, "Library", "private-comparison-name"), "corrupted");
try {
    LibraryBackup.Compare(snapshot, probe);
    throw new InvalidOperationException("Corrupt backup reported as valid.");
} catch (IOException e) when (e is not LibraryBackup.CurrentLibraryUnavailable) { }
// The existing profile has independent changes. Recover beside it, never over it.
try {
    LibraryBackup.RestoreCopy(snapshot, probe);
    throw new InvalidOperationException("Corrupt recovery accepted.");
} catch (IOException) { }
if (Path.Exists(LibraryBackup.RecoveryPath(probe))) throw new InvalidOperationException("Stranded recovery.");
var recovery = LibraryBackup.RestoreCopy(backup, probe);
if (recovery != probe + ".recovery" || !LibraryBackup.Compare(backup, recovery).Matches ||
    Directory.Exists(Path.Combine(recovery, "Browser")) || File.Exists(Path.Combine(recovery, "online.txt")))
    throw new InvalidOperationException("Recovery copy failed.");
var recoveredDraft = Path.Combine(recovery, "Library", "private-comparison-name");
File.WriteAllText(recoveredDraft, "only in recovery");
if (LibraryBackup.ResumeCopy(probe) != recovery) throw new InvalidOperationException("Wrong recovery.");
void MustRefuseResume()
{
    try { LibraryBackup.ResumeCopy(probe); }
    catch (IOException) { return; }
    throw new InvalidOperationException("Invalid recovery accepted.");
}
var marker = Path.Combine(recovery, ".booksite-recovery");
var savedMarker = File.ReadAllBytes(marker);
File.Delete(marker);
MustRefuseResume();
File.WriteAllText(marker, "other");
MustRefuseResume();
File.WriteAllBytes(marker, savedMarker);
var downloads = Path.Combine(recovery, "Downloads");
Directory.Move(downloads, downloads + ".aside");
MustRefuseResume();
Directory.Move(downloads + ".aside", downloads);
if (LibraryBackup.ResumeCopy(probe) != recovery) throw new InvalidOperationException("Recovery inaccessible.");
try {
    LibraryBackup.RestoreCopy(backup, probe);
    throw new InvalidOperationException("Second restore accepted.");
} catch (IOException) { }
if (File.ReadAllText(recoveredDraft) != "only in recovery" || File.ReadAllText(draft) != "later" ||
    !LibraryBackup.Compare(backup, args[0]).Matches)
    throw new InvalidOperationException("Recovery isolation failed.");
// A failed archive must leave the editable recovery in place and retryable.
var recoveryManifest = Path.Combine(recovery, "booksite-v1.json");
void MustPreserveCopy()
{
    try { LibraryBackup.ArchiveCopy(probe); }
    catch (IOException) {
        if (LibraryBackup.ResumeCopy(probe) == recovery && File.ReadAllText(recoveredDraft) == "only in recovery") return;
    }
    throw new InvalidOperationException("Failed archive lost the recovery.");
}
File.WriteAllText(recoveryManifest, "existing file");
MustPreserveCopy();
if (File.ReadAllText(recoveryManifest) != "existing file") throw new InvalidOperationException("Overwrote existing file.");
File.Delete(recoveryManifest);
using (File.Open(recoveredDraft, FileMode.Open, FileAccess.Read, FileShare.None)) {
    try { LibraryBackup.ArchiveCopy(probe); throw new InvalidOperationException("Locked draft archived."); }
    catch (IOException) { }
}
if (Path.Exists(recoveryManifest)) throw new InvalidOperationException("Partial manifest.");
var browser = Directory.CreateDirectory(Path.Combine(recovery, "Browser"));
File.WriteAllText(Path.Combine(browser.FullName, "preferences"), "private");
var archived = LibraryBackup.ArchiveCopy(probe);
if (Path.Exists(recovery) || !LibraryBackup.Compare(archived, archived).Matches ||
    !File.Exists(Path.Combine(archived, "Browser", "preferences"))) throw new InvalidOperationException("Archive incomplete.");
var prefix = recovery + "-";
var earlier = prefix + "20010101-120000-" + Guid.NewGuid().ToString("N");
Directory.CreateDirectory(earlier);
File.Copy(Path.Combine(archived, ".booksite-recovery"), Path.Combine(earlier, ".booksite-recovery"));
File.WriteAllText(Path.Combine(earlier, "booksite-v1.json"), "damaged");
foreach (var invalid in new[] { prefix + "20261301-100000-" + Guid.NewGuid().ToString("N"),
    prefix + "partial", earlier + ".partial", probe + "-other.recovery-20010101-120000-" + Guid.NewGuid().ToString("N") }) {
    Directory.CreateDirectory(invalid);
    File.Copy(Path.Combine(earlier, ".booksite-recovery"), Path.Combine(invalid, ".booksite-recovery"));
    File.Copy(Path.Combine(earlier, "booksite-v1.json"), Path.Combine(invalid, "booksite-v1.json"));
}
var choices = LibraryBackup.Archives(probe, out var skipped);
if (skipped != 0) throw new InvalidOperationException("Unrelated folders reported as failures.");
if (!choices.SequenceEqual(new[] { archived, earlier })) throw new InvalidOperationException("Archive discovery.");
try {
    LibraryBackup.RestoreCopy(choices[1], probe);
    throw new InvalidOperationException("Invalid archive restored.");
} catch (IOException) { }
if (Path.Exists(recovery)) throw new InvalidOperationException("Invalid archive occupied recovery.");
File.WriteAllText(Path.Combine(earlier, ".booksite-recovery"), "unknown");
if (!LibraryBackup.Archives(probe, out skipped).SequenceEqual(new[] { archived }) || skipped != 1) throw new InvalidOperationException("Unknown marker.");
using (File.Open(Path.Combine(archived, ".booksite-recovery"), FileMode.Open, FileAccess.Read, FileShare.None)) {
    if (LibraryBackup.Archives(probe, out skipped).Length != 0 || skipped != 2)
        throw new InvalidOperationException("Unreadable archives silently disappeared.");
}
var logs = Path.Combine(args[1], "logs");
var alert = LocalErrors.Record(logs, BooksiteAction.Restore, new IOException("private-title https://example.invalid/secret"));
var log = Path.Combine(logs, "errors.jsonl");
var entry = System.Text.Json.JsonDocument.Parse(File.ReadAllText(log)).RootElement;
if (!alert.Contains(entry.GetProperty("id").GetString()!) || entry.GetProperty("action").GetString() != "Restore" ||
    entry.GetProperty("error").GetString() != "IOException" || File.ReadAllText(log).Contains("private-title") ||
    File.ReadAllText(log).Contains("secret")) throw new InvalidOperationException("Unsafe or missing diagnostics.");
var busy = LocalErrors.LocalResponse("/novels/~secret/read/one", 503);
var rejectedVideo = LocalErrors.RecordResponse(logs, "/studio/profile/posts", 502, "video-rejected:storage:aabbcc123456");
var videoEntry = System.Text.Json.JsonDocument.Parse(File.ReadLines(log).Last()).RootElement;
if (!rejectedVideo.Advice.Contains("free space") || !rejectedVideo.Detail.Contains("aabbcc123456") ||
    videoEntry.GetProperty("id").GetString() != "aabbcc123456" || videoEntry.GetProperty("error").GetString() != "storage" ||
    LocalErrors.RecordResponse(logs, "/studio/profile/posts", 502, "video-rejected:secret:aabbcc123456").Advice.Contains("Nothing was posted") ||
    File.ReadAllText(log).Contains("secret")) throw new InvalidOperationException("Unsafe video diagnostics.");
var damagedBook = LocalErrors.LocalResponse("/novels/~secret", 500);
if (busy.Action != BooksiteAction.OfflineRead || !busy.Advice.Contains("folder access") ||
    damagedBook.Action != BooksiteAction.OfflineRead || !damagedBook.Advice.Contains("same edition") ||
    busy.Advice.Contains("secret") || damagedBook.Advice.Contains("secret"))
    throw new InvalidOperationException("Wrong offline copy recovery advice.");
var shelfFailure = LocalErrors.LocalResponse("/local", 503);
if (shelfFailure.Action != BooksiteAction.OfflineRead || !shelfFailure.Advice.Contains("Downloads") ||
    LocalErrors.LocalResponse("/local", 500).Action != BooksiteAction.LocalRequest)
    throw new InvalidOperationException("Wrong partial library recovery advice.");
var driveFailure = LocalErrors.LocalResponse("/local/drive", 503);
if (driveFailure.Action != BooksiteAction.DriveSignIn || !driveFailure.Advice.Contains("retry") ||
    driveFailure.Advice.Contains("storage") || LocalErrors.LocalResponse("/other", 503).Action != BooksiteAction.LocalRequest ||
    LocalErrors.LocalResponse("/local/drive", 500).Action != BooksiteAction.LocalRequest)
    throw new InvalidOperationException("Wrong Drive recovery advice.");
var driveAlert = LocalErrors.Record(logs, driveFailure.Action, status: 503);
var driveEntry = System.Text.Json.JsonDocument.Parse(File.ReadLines(log).Last()).RootElement;
if (!driveAlert.Contains(driveEntry.GetProperty("id").GetString()!) ||
    driveEntry.GetProperty("action").GetString() != "DriveSignIn" || driveEntry.GetProperty("status").GetInt32() != 503)
    throw new InvalidOperationException("Drive failure reference lost.");
using (var full = File.OpenWrite(log)) full.SetLength(LocalErrors.Limit);
LocalErrors.Record(logs, BooksiteAction.LocalRequest, status: 503);
if (new FileInfo(log + ".1").Length != LocalErrors.Limit || !File.ReadAllText(log).Contains("503") ||
    !LocalErrors.Record(log, BooksiteAction.Archive).Contains("could not be written"))
    throw new InvalidOperationException("Log rotation or failure reporting.");
var resumed = LibraryBackup.RestoreCopy(choices[0], probe);
if (resumed != recovery || File.ReadAllText(recoveredDraft) != "only in recovery" ||
    Path.Exists(Path.Combine(resumed, "Browser")) || File.ReadAllText(draft) != "later")
    throw new InvalidOperationException("Archived draft or privacy boundary lost.");
LibraryBackup.Restore(backup, Path.Combine(args[1], "restored"));
using var receipt = File.Open(Path.Combine(AppContext.BaseDirectory, "restore.ok"), FileMode.CreateNew);
