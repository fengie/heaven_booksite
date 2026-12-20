using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using System.Windows.Automation;

// Use only the disposable hosted Windows account. No personal profile fallback.
if (Environment.GetEnvironmentVariable("RUNNER_ENVIRONMENT") != "github-hosted" ||
    Environment.GetEnvironmentVariable("GITHUB_REPOSITORY") != "fengie/heaven_booksite" ||
    Environment.GetEnvironmentVariable("GITHUB_JOB") != "package")
    throw new InvalidOperationException("Requires the hosted package job.");

var temp = Environment.GetEnvironmentVariable("RUNNER_TEMP") ?? throw new InvalidOperationException();
var exe = Path.Combine(temp, "playtest", "Extracted playtest", "BooksiteLocal.exe");
var parent = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Heaven");
var home = Path.Combine(parent, "BooksiteLocal");
var copy = home + ".recovery";
if (!File.Exists(exe) || Path.Exists(parent) && (File.GetAttributes(parent).HasFlag(FileAttributes.ReparsePoint)
    || Directory.EnumerateFileSystemEntries(parent, "BooksiteLocal*").Any()))
    throw new InvalidOperationException("Expected an extracted editor and unused library paths.");

// Create one valid archive using production code. Compare raw bytes independently.
Directory.CreateDirectory(Path.Combine(home, "Library"));
Directory.CreateDirectory(Path.Combine(home, "Downloads"));
var draft = Path.Combine("Library", "recovery-check.txt");
var media = Path.Combine("Downloads", "sample.bin");
var other = Path.Combine(home, "unmanaged.txt");
File.WriteAllText(Path.Combine(home, draft), "archived");
File.WriteAllBytes(Path.Combine(home, media), [0, 255, 42]);
var backup = LibraryBackup.Save(home, temp);
LibraryBackup.RestoreCopy(backup, home);
const string title = "Only in the saved archive";
var book = JsonSerializer.SerializeToUtf8Bytes(new {
    format = "heaven-booksite/1", title, author = "Test",
    chapters = new[] { new { slug = "one", number = 1, title = "One", body = "Archived chapter" } }
});
var edition = Path.Combine("Downloads", Convert.ToHexStringLower(SHA256.HashData(book)) + ".booksite");
File.WriteAllBytes(Path.Combine(copy, edition), book);
var archive = LibraryBackup.ArchiveCopy(home);
File.WriteAllText(Path.Combine(home, draft), "current");
File.WriteAllBytes(Path.Combine(home, media), [1, 2, 3]);
File.WriteAllText(other, "keep");

void CheckFiles(bool restored)
{
    void Verify(string root, string text, byte[] bytes)
    {
        if (File.ReadAllText(Path.Combine(root, draft)) != text ||
            !File.ReadAllBytes(Path.Combine(root, media)).SequenceEqual(bytes))
            throw new InvalidOperationException("Unexpected library or download content.");
    }
    Verify(home, "current", [1, 2, 3]);
    Verify(archive, "archived", [0, 255, 42]);
    if (Path.Exists(Path.Combine(home, edition)) ||
        !File.ReadAllBytes(Path.Combine(archive, edition)).SequenceEqual(book) ||
        restored && !File.ReadAllBytes(Path.Combine(copy, edition)).SequenceEqual(book))
        throw new InvalidOperationException("Unexpected offline edition.");
    if (File.ReadAllText(other) != "keep" || Path.Exists(copy) != restored)
        throw new InvalidOperationException("Unexpected recovery or unmanaged file state.");
    if (restored) Verify(copy, "archived", [0, 255, 42]);
}

static AutomationElement WaitFor(Process app, string stage, Func<AutomationElement, bool> match)
{
    var clock = Stopwatch.StartNew();
    var owned = new PropertyCondition(AutomationElement.ProcessIdProperty, app.Id);
    while (!app.HasExited && clock.Elapsed < TimeSpan.FromSeconds(20)) {
        try {
            foreach (AutomationElement window in AutomationElement.RootElement.FindAll(TreeScope.Children, owned))
                if (match(window)) return window;
        } catch (ElementNotAvailableException) { }
        Thread.Sleep(150);
    }
    throw new InvalidOperationException("Missing native window at " + stage);
}

static void Choose(Process app, string label)
{
    var buttons = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button);
    AutomationElement? target = null;
    WaitFor(app, label, window => {
        if (window.Current.Name != "Booksite") return false;
        foreach (AutomationElement button in window.FindAll(TreeScope.Descendants, buttons)) {
            if (button.Current.Name == label || button.Current.Name.StartsWith(label + " ", StringComparison.Ordinal)) {
                target = button;
                return true;
            }
        }
        return false;
    });
    ((InvokePattern)target!.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
}

Process Start() => Process.Start(new ProcessStartInfo(exe, "--restore") {
    UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(exe)!
}) ?? throw new InvalidOperationException("Could not start the extracted editor.");

static void CheckExit(Process app)
{
    if (!app.WaitForExit(20000) || app.ExitCode != 0)
        throw new InvalidOperationException("Recovery did not exit cleanly.");
}

using (var app = Start()) {
    Choose(app, "No");
    CheckExit(app);
    CheckFiles(false);
    Console.WriteLine("Decline preserved the library, archive and unmanaged file. No recovery copy.");
}
using (var app = Start()) {
    Choose(app, "Yes");
    var stamp = archive[^48..];
    Choose(app, $"{stamp[..4]}-{stamp[4..6]}-{stamp[6..8]}");
    var link = new AndCondition(new PropertyCondition(AutomationElement.NameProperty, title),
                                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Hyperlink));
    var window = WaitFor(app, "recovered library", w => w.Current.Name == "Booksite - Recovery copy" &&
        w.FindFirst(TreeScope.Descendants, link) is { Current.IsOffscreen: false });
    Console.WriteLine("The recovery shelf displayed the archive-only edition.");
    CheckFiles(true);
    ((WindowPattern)window.GetCurrentPattern(WindowPattern.Pattern)).Close();
    CheckExit(app);
    CheckFiles(true);
    Console.WriteLine("Accepted archive opened separately. Current, archived and recovered bytes verified after exit.");
}
