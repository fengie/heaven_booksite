// Only built in the disposable Windows test directory. Never packaged.
var backup = LibraryBackup.Save(args[0], args[1]);
LibraryBackup.Restore(backup, Path.Combine(args[1], "restored"));
using var receipt = File.Open(Path.Combine(AppContext.BaseDirectory, "restore.ok"), FileMode.CreateNew);
