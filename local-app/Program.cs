using System.Diagnostics;
using System.Text.RegularExpressions;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.VisualBasic;

internal static class Program
{
    // Only fixed stage labels and numeric codes may cross the packaged test boundary.
    internal static void TestFailure(string stage, Exception? error = null)
    {
        Environment.ExitCode = 1;
        if (Console.IsErrorRedirected)
            Console.Error.WriteLine($"BOOKSITE_TEST_ERROR {stage} 0x{error?.HResult ?? 0:X8}");
    }

    internal static void Report(BooksiteAction action, string message, Exception? cause = null, int? status = null)
    {
        var detail = LocalErrors.Record(LocalErrors.Folder, action, cause, status);
        Alert(message, detail);
    }

    internal static void Alert(string message, string detail)
    {
        TaskDialog.ShowDialog(new TaskDialogPage {
            Caption = "Booksite Local — ERROR", Heading = "ERROR", Icon = TaskDialogIcon.Error,
            Text = message + "\n\n" + detail, Buttons = { TaskDialogButton.OK }, AllowCancel = true
        });
    }

    static string? ChooseBackup(string root)
    {
        string[] copies;
        try {
            // A first restore can legitimately precede creation of the local app folder.
            var parent = Path.GetDirectoryName(root)!;
            Directory.CreateDirectory(parent);
            copies = LibraryBackup.Archives(root, out var skipped);
            if (skipped > 0) Report(BooksiteAction.FindArchives,
                $"Could not read {skipped} local archive(s). The list is incomplete. Check the archive folders and permissions or browse to a trusted backup.");
        } catch (Exception e) when (e is IOException or UnauthorizedAccessException) {
            Report(BooksiteAction.FindArchives, "Could not list local archives. Check folder access or browse to a trusted backup.", e);
            copies = [];
        }

        const int size = 3;
        for (int start = 0; start < copies.Length;) {
            var page = new TaskDialogPage {
                Caption = "Booksite", Heading = "Restore a backup",
                Text = "Choose an archive you trust. Booksite checks its files before restoring.",
                DefaultButton = TaskDialogButton.Cancel, AllowCancel = true
            };
            var choices = new Dictionary<TaskDialogButton, string>();
            foreach (var path in copies.Skip(start).Take(size)) {
                var stamp = path[^48..];
                var button = new TaskDialogCommandLinkButton(
                    $"{stamp[..4]}-{stamp[4..6]}-{stamp[6..8]}   {stamp[9..11]}:{stamp[11..13]}:{stamp[13..15]}",
                    $"Archive {stamp[16..24]}");
                choices.Add(button, path);
                page.Buttons.Add(button);
            }
            var older = new TaskDialogCommandLinkButton("Older");
            var newer = new TaskDialogCommandLinkButton("Newer");
            var browse = new TaskDialogCommandLinkButton("Browse folders");
            if (start > 0) page.Buttons.Add(newer);
            if (start + choices.Count < copies.Length) page.Buttons.Add(older);
            page.Buttons.Add(browse);
            page.Buttons.Add(TaskDialogButton.Cancel);
            var selected = TaskDialog.ShowDialog(page);
            if (choices.TryGetValue(selected, out var copy)) return copy;
            if (selected == browse) break;
            if (selected == older) start += size;
            else if (selected == newer) start -= size;
            else return null;
        }
        using var picker = new FolderBrowserDialog { Description = "Choose your own trusted Booksite backup folder" };
        return picker.ShowDialog() == DialogResult.OK ? picker.SelectedPath : null;
    }

    [STAThread]
    static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();
        bool test = args.SequenceEqual(new[] { "--self-test" });
        bool probe = args.SequenceEqual(new[] { "--self-test-return" });
        bool restore = args.SequenceEqual(new[] { "--restore" });
        // Choose once before acquiring the lock. A copy launch must never fall
        // back to a full restore if the original disappears during selection.
        bool separate = restore && Directory.Exists(LibraryWindow.Home);
        string name = "Local\\HeavenBooksiteLocal" + (test || probe ? "-test" : separate ? "-recovery" : "");
        using var instance = new Mutex(true, name, out var first);
        if (probe || !first) {
            if (test || first) { TestFailure("instance-busy"); return; }
            if (restore && !separate) {
                MessageBox.Show("Close Booksite before restoring a library.", "Booksite");
                return;
            }
            // Only signal the existing window. Never forward arguments or library data.
            if (EventWaitHandle.TryOpenExisting(name + "-show", out var signal)) {
                using (signal) signal.Set();
            } else if (probe) Environment.ExitCode = 1;
            else MessageBox.Show("Booksite is already running. Switch to its window from the taskbar.", "Booksite");
            return;
        }
        using var show = new EventWaitHandle(false, EventResetMode.AutoReset, name + "-show");
        string? recovery = null;
        var root = LibraryWindow.Home;
        if (separate && Path.Exists(LibraryBackup.RecoveryPath(root))) {
            var path = LibraryBackup.RecoveryPath(root);
            var reopen = new TaskDialogCommandLinkButton("Reopen", "Continue with the saved changes.");
            var archive = new TaskDialogCommandLinkButton("Archive this copy",
                "Keep it in a new private folder on this device and make room to restore another backup.");
            var choice = TaskDialog.ShowDialog(new TaskDialogPage {
                Caption = "Booksite", Heading = "Your recovery copy",
                Text = "Your working library stays separate.\n\n" + path,
                Buttons = { reopen, archive, TaskDialogButton.Cancel },
                DefaultButton = reopen, AllowCancel = true
            });
            if (choice == archive) {
                string saved;
                try { saved = LibraryBackup.ArchiveCopy(root); }
                catch (Exception error) {
                    Report(BooksiteAction.Archive, "Could not archive this copy. Let the recovery window finish closing, then retry. " +
                        "If the problem persists, reopen the copy and use Back up.\n\n" + path, error);
                    Environment.ExitCode = 1;
                    return;
                }
                MessageBox.Show("Recovery archived. Keep this folder private. It includes accounts and browser data. " +
                    "Use Restore Booksite Local to select this folder or another backup.\n\n" + saved, "Booksite");
                return;
            }
            if (choice != reopen) return;
            try { recovery = LibraryBackup.ResumeCopy(root); }
            catch (Exception error) {
                Report(BooksiteAction.Reopen, "This copy could not be reopened. Keep the folder and its edits. Move it to a private location before restoring a trusted backup.\n\n" + path, error);
                Environment.ExitCode = 1;
                return;
            }
        } else if (restore) {
            if (separate) {
                var path = LibraryBackup.RecoveryPath(root);
                if (MessageBox.Show("Open a separate recovery copy? Your current library will stay in place. " +
                    "The copy includes private drafts, media and accounts and stays on this device after closing. " +
                    "You can copy text back to the normal window. Use Restore again to reopen the copy.\n\n" + path,
                    "Booksite", MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            }
            var selected = ChooseBackup(root);
            if (selected == null) return;
            try {
                Directory.CreateDirectory(Path.GetDirectoryName(root)!);
                if (separate) recovery = LibraryBackup.RestoreCopy(selected, root);
                else LibraryBackup.Restore(selected, root);
            } catch (Exception error) {
                Report(BooksiteAction.Restore, "Restore failed. Check the backup, drive and free space. No existing library was replaced.", error);
                Environment.ExitCode = 1;
                return;
            }
        }
        var scratch = test ? Directory.CreateTempSubdirectory("booksite-check-") : null;
        try {
            var profile = scratch?.CreateSubdirectory("profile");
            if (test) Environment.ExitCode = 1;
            using var window = new LibraryWindow(profile, recovery);
            var ui = SynchronizationContext.Current ?? throw new InvalidOperationException();
            var listener = ThreadPool.RegisterWaitForSingleObject(show, (_, _) =>
                ui.Post(_ => window.ReturnToEditor(), null), null, Timeout.Infinite, false);
            try { Application.Run(window); }
            finally { listener.Unregister(null); }
            if (profile != null && Environment.ExitCode == 0) {
                Environment.ExitCode = 1;
                var backup = LibraryBackup.Save(profile.FullName, scratch!.FullName);
                var copy = LibraryBackup.RestoreCopy(backup, profile.FullName);
                using var restored = new LibraryWindow(profile, LibraryBackup.ResumeCopy(profile.FullName));
                Application.Run(restored);
                if (!Directory.Exists(Path.Combine(copy, "Browser")) ||
                    !LibraryBackup.Compare(backup, profile.FullName).Matches) TestFailure("restore-compare");
            }
        } finally {
            if (scratch != null) CleanTestLibrary(scratch);
        }
    }

    static void CleanTestLibrary(DirectoryInfo scratch)
    {
        // WebView2 may briefly hold its profile after the form has been disposed.
        for (var attempt = 0; attempt < 10; attempt++) {
            try {
                scratch.Refresh();
                if (scratch.Attributes.HasFlag(FileAttributes.ReparsePoint)) break;
                scratch.Delete(recursive: true);
                return;
            } catch (DirectoryNotFoundException) { return; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) {
                if (attempt < 9) Thread.Sleep(250);
            }
        }
        TestFailure("profile-cleanup");
    }
}

sealed class LibraryWindow : Form
{
    string Origin = "http://127.0.0.1:41873";
    const int Limit = 8388608;
    static readonly Color Paper = Color.FromArgb(238, 231, 218);
    readonly WebView2 web = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = Paper };
    readonly ToolStrip bar = new() { GripStyle = ToolStripGripStyle.Hidden, Padding = new Padding(8, 6, 8, 6), Enabled = false };
    readonly Process backend = new();
    public static string Home => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Heaven", "BooksiteLocal");
    readonly string root;
    string? backupParent;
    readonly bool test, recoveryCopy;
    string key = "";
    bool closing, checking, requestAlert;
    int pages;
    System.Net.Sockets.Socket? refusedPort;
    string? retryOrigin;
    string? testNotice;
    readonly TaskCompletionSource<bool> cancelledDraftClose = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public void ReturnToEditor()
    {
        if (closing || IsDisposed || !IsHandleCreated) return;
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        if (!test) Activate();
    }

    public LibraryWindow(DirectoryInfo? scratch, string? recovery)
    {
        test = scratch != null;
        recoveryCopy = recovery != null;
        root = recovery ?? scratch?.FullName ?? Home;
        Text = "Heaven Booksite  ·  On this device";
        if (recovery != null) {
            Text = "Booksite - Recovery copy";
            bar.Items.Add(new ToolStripLabel("Recovery copy") { Overflow = ToolStripItemOverflow.Never });
        }
        Size = new Size(1200, 840);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Paper;
        if (!SystemInformation.HighContrast) {
            bar.RenderMode = ToolStripRenderMode.System;
            bar.BackColor = Paper;
            bar.ForeColor = Color.FromArgb(48, 44, 39);
        }
        ProtectEdits(this);
        Controls.Add(web);
        Controls.Add(bar);
        bar.Items.Add("← Back", null, (_, _) => { if (web.CanGoBack) web.GoBack(); });
        bar.Items.Add("My library", null, (_, _) => Go("/local"));
        bar.Items.Add(new ToolStripSeparator());
        var write = new ToolStripSplitButton("Write") { ToolTipText = "Open the writing studio" };
        write.ButtonClick += (_, _) => Go("/studio/novels");
        write.DropDownItems.Add("Manage novels", null, (_, _) => Go("/studio/novels"));
        write.DropDownItems.Add("Edit author profile", null, (_, _) => Go("/studio/profile"));
        bar.Items.Add(write);
        var add = new ToolStripDropDownButton("Add books");
        add.DropDownItems.Add("Open book file...", null, async (_, _) => await Import(false));
        add.DropDownItems.Add("Download from URL...", null, async (_, _) => await Import(true));
        add.DropDownItems.Add("Google Drive", null, (_, _) => Go("/local/drive"));
        bar.Items.Add(add);
        var device = new ToolStripDropDownButton("Device");
        bar.Items.Add(device);
        device.DropDownItems.Add("Open online site...", null, (_, _) => OpenOnline());
        device.DropDownItems.Add("Open storage folder", null, (_, _) => {
            try { Process.Start(new ProcessStartInfo(root) { UseShellExecute = true }); }
            catch (Exception error) { Program.Report(BooksiteAction.Storage, "Could not open storage. Check folder access.", error); }
        });
        device.DropDownItems.Add(new ToolStripSeparator());
        var checkBackup = new ToolStripMenuItem("Check backup...");
        device.DropDownItems.Add(checkBackup);
        checkBackup.Click += async (_, _) => {
            using var picker = new FolderBrowserDialog {
                Description = "Select your own Booksite backup folder containing booksite-v1.json.",
                ShowNewFolderButton = false
            };
            if (picker.ShowDialog(this) != DialogResult.OK) return;
            var path = picker.SelectedPath;
            checkBackup.Enabled = false;
            checkBackup.Text = "Checking backup...";
            string message;
            Exception? failure = null;
            try {
                var check = await Task.Run(() => LibraryBackup.Compare(path, root));
                message = check.Message();
            } catch (LibraryBackup.CurrentLibraryUnavailable error) {
                failure = error;
                message = "Backup intact. Could not compare it with your saved files. Keep the current library and check again after saving.";
            } catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException) {
                failure = error;
                message = "Could not verify this backup. Check the selected folder, drive and permissions. Keep your current library in place.";
            }
            if (closing || IsDisposed) return;
            checkBackup.Text = "Check backup...";
            checkBackup.Enabled = true;
            if (failure != null) Program.Report(BooksiteAction.Compare, message, failure);
            else MessageBox.Show(this, message, "Booksite");
        };
        device.DropDownItems.Add("Back up and close...", null, (_, _) => {
            using var picker = new FolderBrowserDialog {
                Description = "Choose a private local folder outside Booksite. The unencrypted backup includes drafts, media, downloads and accounts. Avoid shared or synced folders."
            };
            if (picker.ShowDialog(this) != DialogResult.OK) return;
            backupParent = picker.SelectedPath;
            Close();
        });
        if (test) {
            static string[] Actions(ToolStripItemCollection items) => items.Cast<ToolStripItem>()
                .Where(item => item is not (ToolStripSeparator or ToolStripLabel))
                .Select(item => item.Text ?? "").ToArray();
            if (!Actions(bar.Items).SequenceEqual(["← Back", "My library", "Write", "Add books", "Device"]) ||
                !Actions(write.DropDownItems).SequenceEqual(["Manage novels", "Edit author profile"]) ||
                !Actions(add.DropDownItems).SequenceEqual(["Open book file...", "Download from URL...", "Google Drive"]) ||
                !Actions(device.DropDownItems).SequenceEqual(["Open online site...", "Open storage folder", "Check backup...", "Back up and close..."]))
                throw new InvalidOperationException("Review desktop command groups and recovery actions.");
        }
        Shown += async (_, _) => await Start();
        FormClosed += (_, _) => {
            closing = true;
            refusedPort?.Dispose();
            if (key.Length > 0 && !backend.HasExited) backend.StandardInput.Close();
            try {
                if (backupParent != null || (test && Environment.ExitCode == 0)) {
                    if (!backend.WaitForExit(15000) || backend.ExitCode != 0) throw new IOException();
                    if (test) LibraryBackup.SelfTest(root);
                    else {
                        var saved = LibraryBackup.Save(root, backupParent!);
                        MessageBox.Show("Verified backup saved in " + saved, "Booksite");
                    }
                }
            } catch (Exception error) {
                Environment.ExitCode = 1;
                if (test) Program.TestFailure("shutdown-backup", error);
                else Program.Report(BooksiteAction.Backup, "Backup failed. Your library is still in place. Check the drive and free space. Keep any .partial folders private.", error);
            } finally { backend.Dispose(); }
        };
    }
    // WinForms disposal bypasses page navigation. Ask the same editor guards
    // used by Back, without navigating, saving, or reading any manuscript text.
    void ProtectEdits(Form window)
    {
        bool approved = false;
        window.FormClosing += async (_, e) => {
            if (approved || closing || e.CloseReason != CloseReason.UserClosing || e.Cancel) return;
            e.Cancel = true;
            if (checking) return;
            checking = true;
            // Complete the first close event before any retry, even during startup.
            await Task.Yield();
            if (window.IsDisposed) { checking = false; return; }
            var windows = window.OwnedForms.Append(window).Where(f => !f.IsDisposed).ToArray();
            var enabled = windows.Where(f => f.Enabled).ToArray();
            foreach (var form in enabled) form.Enabled = false;
            bool pending = false, unknown = false;
            Exception? checkError = null;
            try {
                foreach (var view in windows.SelectMany(f => f.Controls.OfType<WebView2>())) {
                    if (view.CoreWebView2 is not { } core) continue;
                    var clean = await core.ExecuteScriptAsync(
                        "window.dispatchEvent(new Event('beforeunload', { cancelable: true }))"
                    ).WaitAsync(TimeSpan.FromSeconds(3));
                    if (clean == "false") pending = true;
                    else if (clean != "true") unknown = true;
                }
            } catch (Exception error) { unknown = true; checkError = error; }
            finally {
                foreach (var form in enabled) if (!form.IsDisposed) form.Enabled = true;
            }
            if (window.IsDisposed) { checking = false; return; }
            if (unknown && !test) {
                Program.Report(BooksiteAction.EditorCheck, "Could not check for unsaved edits. Save or copy your work before closing.", checkError);
            }
            if ((pending || unknown) && backupParent != null) {
                backupParent = null;
                checking = false;
                if (!unknown) MessageBox.Show(window, "Save your edits before backing up. Booksite remains open.", "Booksite");
                return;
            }
            if (pending || unknown) {
                if (test) {
                    if (unknown || pages != 4) { checking = false; Fail("Unexpected editor state."); return; }
                    cancelledDraftClose.TrySetResult(true);
                    checking = false;
                    return;
                }
                string warning = unknown ? "Could not check for unsaved edits. Close anyway?" : "Discard unsaved edits and close?";
                if (MessageBox.Show(window, warning, "Booksite", MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes) {
                    checking = false;
                    return;
                }
            }
            approved = true;
            try { window.Close(); }
            finally { checking = false; approved = false; }
        };
    }
    void Go(string path) => web.CoreWebView2.Navigate(Origin + path);
    bool Here(string url) => Uri.TryCreate(url, UriKind.Absolute, out var u) &&
        u.GetLeftPart(UriPartial.Authority) == Origin && u.UserInfo == "";
    string testStage = "service-start";
    void Fail(string reason, Exception? error = null, BooksiteAction action = BooksiteAction.Start)
    {
        if (closing) return;
        Environment.ExitCode = 1;
        if (!test) Program.Report(action, reason, error);
        if (test) {
            Program.TestFailure(action == BooksiteAction.Service ? "backend-exited" : testStage, error);
            closing = true;
        }
        Close();
    }
    async Task Start()
    {
        try
        {
            Directory.CreateDirectory(root);
            var app = Path.Combine(AppContext.BaseDirectory, "runtime");
            var info = new ProcessStartInfo(Path.Combine(app, "node.exe")) {
                WorkingDirectory = app, UseShellExecute = false, RedirectStandardInput = true,
                RedirectStandardOutput = true, CreateNoWindow = true
            };
            info.Environment.Remove("NODE_OPTIONS");
            info.Environment.Remove("NODE_PATH");
            info.ArgumentList.Add("local-app/local.mjs");
            info.ArgumentList.Add(root);
            if (recoveryCopy) info.ArgumentList.Add("--recovery");
            else if (test) info.ArgumentList.Add("--self-test");
            backend.StartInfo = info;
            backend.EnableRaisingEvents = true;
            backend.Exited += (_, _) => {
                if (!closing && IsHandleCreated) BeginInvoke(() => Fail("Local service stopped. Close any other local edition and reopen Booksite.", action: BooksiteAction.Service));
            };
            backend.Start();
            key = await backend.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15)) ?? "";
            if (!Regex.IsMatch(key, "^[a-f0-9]{64}$")) throw new IOException();
            if (test || recoveryCopy)
            {
                var line = await backend.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15));
                if (!ushort.TryParse(line, out var port) || port == 0) throw new IOException();
                Origin = $"http://127.0.0.1:{port}";
            }
            testStage = "webview-start";
            await web.EnsureCoreWebView2Async(await CoreWebView2Environment.CreateAsync(null, Path.Combine(root, "Browser")));
            // The local origin survives upgrades. Drop only this app's cached
            // responses, preserving reading progress, browser storage and login.
            await web.CoreWebView2.Profile.ClearBrowsingDataAsync(CoreWebView2BrowsingDataKinds.DiskCache);
            Configure(web.CoreWebView2);
            if (test && !recoveryCopy) {
                // Exercise a real failed navigation on a reserved, non-listening
                // loopback port. Never send the device key to the test endpoint.
                refusedPort = new(System.Net.Sockets.AddressFamily.InterNetwork,
                    System.Net.Sockets.SocketType.Stream, System.Net.Sockets.ProtocolType.Tcp) { ExclusiveAddressUse = true };
                refusedPort.Bind(new System.Net.IPEndPoint(System.Net.IPAddress.Loopback, 0));
                retryOrigin = Origin;
                Origin = $"http://{refusedPort.LocalEndPoint}";
                Go("/local?private-probe");
                return;
            }
            bar.Enabled = true;
            Go(test && recoveryCopy ? "/novels/demo/read/first" : "/local");
        }
        catch (Exception error) { Fail(recoveryCopy
            ? "Could not open the recovery copy. Check the WebView2 runtime and recovery folder. Your original library is unchanged."
            : "Could not start Booksite. Check the WebView2 runtime, local folder and availability of port 41873.", error); }
    }
    void Configure(CoreWebView2 core)
    {
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.IsWebMessageEnabled = false;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.IsPasswordAutosaveEnabled = false;
        core.Settings.IsGeneralAutofillEnabled = false;
        core.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
        core.NavigationStarting += (_, e) => { if (!Here(e.Uri) && e.Uri != "about:blank") e.Cancel = true; };
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All, CoreWebView2WebResourceRequestSourceKinds.All);
        core.WebResourceRequested += (_, e) => {
            if (Here(e.Request.Uri)) {
                if (refusedPort == null) e.Request.Headers.SetHeader("X-Booksite-Device", key);
            }
            else e.Response = core.Environment.CreateWebResourceResponse(null, 403, "Offline", "");
        };
        if (!test) core.WebResourceResponseReceived += (_, e) => {
            int status = e.Response.StatusCode;
            if (closing || !Here(e.Request.Uri) || status is < 500 or > 599) return;
            var headers = e.Response.Headers;
            var marker = status == 502 && headers.Contains("X-Booksite-Post") ? headers.GetHeader("X-Booksite-Post") : null;
            var failure = LocalErrors.RecordResponse(LocalErrors.Folder, new Uri(e.Request.Uri).AbsolutePath, status, marker);
            // WebView2 callbacks must return before opening a modal. Record every
            // response but show only one dialog during a burst of resource failures.
            if (requestAlert) return;
            requestAlert = true;
            BeginInvoke(() => {
                try {
                    if (!closing) Program.Alert(failure.Advice, failure.Detail);
                } finally { requestAlert = false; }
            });
        };
        core.NewWindowRequested += async (_, e) => {
            e.Handled = true;
            if (checking || !e.IsUserInitiated || (!Here(e.Uri) && e.Uri != "about:blank")) return;
            using var deferral = e.GetDeferral();
            var preview = new Form { Text = "Booksite preview", Size = new Size(890, 740) };
            var child = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Paper };
            ProtectEdits(preview);
            preview.Controls.Add(child);
            try {
                await child.EnsureCoreWebView2Async(core.Environment);
                if (checking || closing) { preview.Dispose(); return; }
                Configure(child.CoreWebView2);
                e.NewWindow = child.CoreWebView2;
                preview.Show(this);
            } catch (Exception error) {
                preview.Dispose();
                if (!test && !closing) {
                    var detail = LocalErrors.Record(LocalErrors.Folder, BooksiteAction.Preview, error);
                    BeginInvoke(() => Program.Alert("Could not open the preview. Keep your editor open and retry.", detail));
                }
            }
        };
        core.NavigationCompleted += (_, e) => {
            // A transport failure has no server error response. Superseded
            // navigations and HTTP errors already have their own handling.
            if (closing || e.IsSuccess || e.HttpStatusCode >= 400 ||
                e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
            var detail = LocalErrors.Record(test ? Path.Combine(root, "TestLogs") : LocalErrors.Folder,
                BooksiteAction.Navigation, status: (int)e.WebErrorStatus);
            var advice = "Booksite could not load this page. Keep unsaved editors open. " +
                "Choose My library in the main window to retry. If this continues, copy your edits before restarting Booksite.";
            if (test) testNotice = advice + " " + detail;
            else BeginInvoke(() => { if (!closing) Program.Alert(advice, detail); });
        };
        if (test) core.NavigationCompleted += async (_, e) => {
            try {
                if (refusedPort != null) {
                    testStage = "navigation-error";
                    refusedPort.Dispose();
                    refusedPort = null;
                    var log = Path.Combine(root, "TestLogs", "errors.jsonl");
                    if (e.IsSuccess || e.HttpStatusCode != 0 || testNotice == null || !testNotice.Contains("My library") ||
                        !File.Exists(log)) throw new IOException();
                    var line = File.ReadAllText(log);
                    using var record = System.Text.Json.JsonDocument.Parse(line);
                    var id = record.RootElement.GetProperty("id").GetString();
                    if (string.IsNullOrEmpty(id) || !testNotice.Contains(id) ||
                        record.RootElement.GetProperty("action").GetString() != "Navigation" ||
                        record.RootElement.GetProperty("status").GetInt32() != (int)e.WebErrorStatus ||
                        line.Contains("private-probe") || line.Contains(Origin)) throw new IOException();
                    Origin = retryOrigin!;
                    bar.Enabled = true;
                    testStage = "add-books-drive";
                    bar.Items.OfType<ToolStripDropDownButton>().Single(item => item.Text == "Add books")
                        .DropDownItems.Cast<ToolStripItem>().Single(item => item.Text == "Google Drive").PerformClick();
                    return;
                }
                if (testStage == "add-books-drive") {
                    if (!e.IsSuccess || new Uri(core.Source).AbsolutePath != "/local/drive" ||
                        await core.ExecuteScriptAsync("!!document.querySelector('form[action=\"/local/drive\"]')") != "true")
                        throw new IOException();
                    testStage = "return-to-library";
                    bar.Items.Cast<ToolStripItem>().Single(item => item.Text == "My library").PerformClick();
                    return;
                }
                testStage = recoveryCopy ? "restore-reader" : $"navigation-{pages}";
                if (!e.IsSuccess) throw new IOException();
                // The self-test always uses a fresh directory. Exercise real forms and HTTP writes.
                // Reopen the saved chapter in a fresh browser on the second launch.
                int step = (recoveryCopy ? 4 : 0) + pages++;
                testStage = step switch {
                    0 => "local-owner", 1 => "studio", 2 => "create-novel", 3 => "edit-chapter",
                    4 => recoveryCopy ? "restore-reader" : "read-chapter",
                    5 => "restore-private-draft", _ => "unexpected-page"
                };
                string script = step switch {
                    0 => "if(document.querySelectorAll('header nav a[href=\"/account\"]').length!==1) throw Error();document.querySelector(\"form[action='/studio/local-owner'] button\").click()",
                    1 => "if(!document.querySelector(\"form[action='/account/sign-out']\")) throw Error();document.querySelector(\"a[href='/studio/novels']\").click()",
                    2 => "const f=document.querySelector('form'); f.elements.slug.value='demo'; f.elements.title.value='Offline story'; f.requestSubmit()",
                    3 => "const f=document.querySelector('[data-chapter-editor]'); f.elements.slug.value='first'; f.elements.title.value='Opening'; f.elements.body.value='Saved offline'; f.elements.body.dispatchEvent(new Event('input',{bubbles:true}))",
                    4 => "const text=document.querySelector('[data-reader]')?.innerText; if(!text?.includes('Saved offline') || text.includes('Unpublished revision')) throw Error()",
                    5 => "const f=document.querySelector('[data-chapter-editor]'); if(f.elements.slug.value !== 'first' || f.elements.body.value !== 'Unpublished revision') throw Error()",
                    _ => throw new IOException()
                };
                var result = await core.ExecuteScriptAsync("(()=>{" + script + ";return true})()");
                if (result != "true") throw new IOException();
                if (step == 3) {
                    // A second process must restore this editor, including unsaved text.
                    testStage = "return-to-editor";
                    WindowState = FormWindowState.Minimized;
                    if (WindowState != FormWindowState.Minimized) throw new IOException();
                    using var second = Process.Start(new ProcessStartInfo(Environment.ProcessPath!, "--self-test-return") {
                        UseShellExecute = false, WindowStyle = ProcessWindowStyle.Hidden
                    }) ?? throw new IOException();
                    await second.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
                    for (int i = 0; i < 50 && WindowState == FormWindowState.Minimized; i++) await Task.Delay(50);
                    if (second.ExitCode != 0 || WindowState == FormWindowState.Minimized || pages != 4)
                        throw new IOException();
                    // Closing the native window must leave a cancelled edit intact.
                    testStage = "cancel-close";
                    Environment.ExitCode = 1;
                    Close();
                    if (!await cancelledDraftClose.Task.WaitAsync(TimeSpan.FromSeconds(6))) throw new IOException();
                    testStage = "publish-chapter";
                    var publish = await core.ExecuteScriptAsync("""
                        (() => {
                          const f = document.querySelector('[data-chapter-editor]');
                          if (f.elements.body.value !== 'Saved offline') return false;
                          f.requestSubmit(f.querySelector('[value=publish]'));
                          return true;
                        })()
                        """);
                    if (publish != "true") throw new IOException();
                    async Task WaitForPage(string check)
                    {
                        for (int i = 0; i < 100; i++) {
                            if (await core.ExecuteScriptAsync(check) == "true") return;
                            await Task.Delay(100);
                        }
                        throw new TimeoutException();
                    }
                    await WaitForPage("!!document.querySelector(\"a[href='/novels/demo/read/first']\")");
                    // A later Save draft must survive recovery without changing the reader's edition.
                    testStage = "save-private-draft";
                    var draft = await core.ExecuteScriptAsync("""
                        (() => {
                          const f = document.querySelector('[data-chapter-editor]');
                          if (f.elements.slug.value !== 'first' || !f.elements.revision.value) return false;
                          f.elements.body.value = 'Unpublished revision';
                          f.elements.body.dispatchEvent(new Event('input', { bubbles: true }));
                          f.requestSubmit(f.querySelector('[value=draft]'));
                          return true;
                        })()
                        """);
                    if (draft != "true") throw new IOException();
                    await WaitForPage("document.querySelector('main .notice[role=status]')?.innerText.trim() === 'Draft saved.'");
                    Go("/novels/demo/read/first");
                    return;
                }
                if (step == 4 && recoveryCopy) {
                    Go("/studio/novels/demo?chapter=first");
                    return;
                }
                if (step == 4 || step == 5) { Environment.ExitCode = 0; Close(); }
            } catch (Exception error) { Fail("Self-test failed.", error); }
        };
    }
    static Uri? Address(string message, string initial)
    {
        string text = Interaction.InputBox(message, "Booksite online · optional", initial).Trim();
        if (text == "") return null;
        if (Uri.TryCreate(text, UriKind.Absolute, out var uri) && uri.Scheme == "https" && uri.UserInfo == "" &&
            !uri.IsLoopback && uri.Query == "" && uri.Fragment == "") return uri;
        MessageBox.Show("Use a full HTTPS address without passwords, query or fragment.");
        return null;
    }
    void OpenOnline()
    {
        try {
            var path = Path.Combine(root, "online.txt");
            var uri = Address("Open your Booksite server in your browser. Local files stay here. Enter the server address.",
                File.Exists(path) ? File.ReadAllText(path) : "https://");
            if (uri == null) return;
            var site = uri.GetLeftPart(UriPartial.Authority);
            Process.Start(new ProcessStartInfo(site + "/novels") { UseShellExecute = true });
            File.WriteAllText(path, site);
        } catch (Exception error) { Program.Report(BooksiteAction.Online, "Could not open or remember the online library. Local reading still works.", error); }
    }
    async Task Import(bool online)
    {
        try {
            byte[] data;
            if (online) {
                var uri = Address("Paste a public Booksite novel address. Only published text is copied. For members-only books use Online, then Open book.", "https://");
                if (uri == null) return;
                if (!Regex.IsMatch(uri.AbsolutePath, "^/(chapters|novels/[a-z0-9-]+)$")) throw new IOException();
                using var cloud = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false }) {
                    Timeout = TimeSpan.FromSeconds(35), MaxResponseContentBufferSize = Limit };
                using var download = await cloud.GetAsync(uri.AbsoluteUri + "?download=booksite");
                if (download.StatusCode != System.Net.HttpStatusCode.OK || download.Content.Headers.ContentType?.MediaType != "application/octet-stream")
                    throw new IOException();
                data = await download.Content.ReadAsByteArrayAsync();
            } else {
                using var open = new OpenFileDialog { Filter = "Booksite novels|*.booksite", CheckFileExists = true };
                if (open.ShowDialog(this) != DialogResult.OK) return;
                using var file = File.OpenRead(open.FileName);
                if (file.Length > Limit) throw new IOException();
                data = new byte[file.Length];
                await file.ReadExactlyAsync(data);
            }
            using var local = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false, UseProxy = false });
            local.DefaultRequestHeaders.Add("Origin", Origin);
            local.DefaultRequestHeaders.Add("X-Booksite-Device", key);
            using var body = new ByteArrayContent(data);
            body.Headers.ContentType = new("application/octet-stream");
            using var result = await local.PostAsync(Origin + "/local/import", body);
            var id = await result.EnsureSuccessStatusCode().Content.ReadAsStringAsync();
            if (!Regex.IsMatch(id, "^[0-9a-f]{64}$")) throw new IOException();
            Go("/novels/~" + id);
        } catch (Exception error) { Program.Report(online ? BooksiteAction.Download : BooksiteAction.Import, "Could not add this novel. Check the file or server, size (8 MiB maximum) and available space. Existing copies stay on this device.", error); }
    }
}
