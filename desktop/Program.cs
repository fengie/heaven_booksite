using System.Diagnostics;
using System.Net.Http;
using System.Reflection;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Heaven.Desktop;

internal sealed record Product(string Name, string Id, string Repository, string? DefaultOrigin);
internal static class Program
{
    private const string BooksiteRepository = "fengie/heaven_booksite";

    private static string? ReadDefaultOrigin() => typeof(Program).Assembly
        .GetCustomAttributes<AssemblyMetadataAttribute>()
        .SingleOrDefault(attribute => attribute.Key == "HeavenBooksiteDefaultOrigin")?.Value;

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.SequenceEqual(new[] { "--self-test" }))
        {
            try
            {
                // A configured origin must pass the packaged policy self-test.
                OriginPolicy.SelectStartupOrigin(null, ReadDefaultOrigin());
                PolicyChecks.RunAsync().GetAwaiter().GetResult();
                return 0;
            }
            catch { return 1; }
        }
        if (args.SequenceEqual(new[] { "--self-test-webview-exports" }))
        {
            try
            {
                ApplicationConfiguration.Initialize();
                return WebViewExportChecks.Run();
            }
            catch { return 1; }
        }

        if (args.Length == 6 && args[0] == "--self-test-package")
        {
            try
            {
                PackageStagingChecks.VerifyCandidateAsync(args[1], args[2], args[3], args[4], args[5])
                    .GetAwaiter().GetResult();
                return 0;
            }
            catch { return 1; }
        }
        if (args.Length == 3 && args[0] == "--verify-origin")
        {
            BackendVerification result;
            try
            {
                result = BackendProbe.VerifyAsync(OriginPolicy.Parse(args[1]), BooksiteRepository,
                    args[2], default).GetAwaiter().GetResult();
            }
            catch (ArgumentException) { result = new(2, "invalid-origin"); }
            catch { result = new(3, "backend-unavailable"); }
            Console.WriteLine(JsonSerializer.Serialize(new
            {
                scope = "anonymous-windows-client",
                status = result.Status,
                sourceSha = result.SourceSha
            }));
            return result.ExitCode;
        }

        if (args.Length is 3 or 5 && args[0] == "--verify-release")
        {
            // Deliberately explicit and verification-only. The ordinary GUI
            // never selects or executes a local verifier or installs an update.
            try
            {
                if (!Version.TryParse(args[2], out var version) || version.Build < 0 ||
                    version.Revision != -1 || version.ToString(3) != args[2]) return 2;
                var pin = args.Length == 5 ? new ReleaseVerificationPin(args[3], args[4]) : null;
                WindowsUpdatePreparation.VerifyReleaseAsync(args[1], version, default, pin)
                    .GetAwaiter().GetResult();
                return 0;
            }
            catch { return 1; }
        }
        if (args.Length == 5 && (args[0] == "--install-release" || args[0] == "--self-test-install-release"))
        {
            // A user explicitly supplies the trusted verifier and both release
            // pins. No GUI path or metadata discovery can activate a preview.
            try
            {
                if (!Version.TryParse(args[2], out var version) || version.Build < 0 ||
                    version.Revision != -1 || version.ToString(3) != args[2]) return 2;
                var pin = new ReleaseVerificationPin(args[3], args[4]);
                if (args[0] == "--self-test-install-release")
                    InstallTransactionChecks.VerifyRetainedInstallationAsync(args[1], version, pin)
                        .GetAwaiter().GetResult();
                else
                    WindowsUpdatePreparation.InstallReleaseAsync(args[1], version, pin, default)
                        .GetAwaiter().GetResult();
                return 0;
            }
            // Classify fixture failure without printing provider bodies, local
            // paths, credentials or changing the manual installation result.
            catch (HttpRequestException) when (args[0] == "--self-test-install-release") { return 11; }
            catch (OperationCanceledException) when (args[0] == "--self-test-install-release") { return 12; }
            catch (InvalidDataException) when (args[0] == "--self-test-install-release") { return 13; }
            catch (UnauthorizedAccessException) when (args[0] == "--self-test-install-release") { return 14; }
            catch (IOException) when (args[0] == "--self-test-install-release") { return 15; }
            catch { return 1; }
        }
        if (args.SequenceEqual(new[] { "--rollback-installed" }))
        {
            try
            {
                WindowsInstallTransaction.RollbackAsync(WindowsInstallTransaction.LocalRoot(create: false),
                    WindowsInstallTransaction.CheckInstalledHealthAsync, default).GetAwaiter().GetResult();
                return 0;
            }
            catch { return 1; }
        }
        if (args.SequenceEqual(new[] { "--launch-installed" }))
        {
            try
            {
                WindowsInstallTransaction.LaunchCurrentAsync(WindowsInstallTransaction.LocalRoot(create: false), default)
                    .GetAwaiter().GetResult();
                return 0;
            }
            catch { return 1; }
        }
        if (args.Length != 0) return 2;
        ApplicationConfiguration.Initialize();
        Application.Run(new DesktopHost(new Product("Heaven Booksite", "HeavenBooksite", BooksiteRepository, ReadDefaultOrigin())));
        return 0;
    }
}

// Shared host shape: product metadata, origin policy, isolated local profile and
// a verified backend. Product content and account authorization remain server-owned.
internal sealed class DesktopHost : Form
{
    private readonly Product product;
    private readonly string state;
    private readonly TextBox address = new() { Width = 340 };
    private readonly Button connect = new() { Text = "Connect", AutoSize = true };
    private readonly Button back = new() { Text = "Back", AutoSize = true, Enabled = false };
    private readonly Button refresh = new() { Text = "Reload", AutoSize = true, Enabled = false };
    private readonly Label status = new() { AutoSize = true, Text = "Enter the approved HTTPS address." };
    private readonly Button checkUpdates = new() { Text = "Check updates", AutoSize = true };
    private readonly Button openRelease = new() { Text = "Open release", AutoSize = true, Enabled = false };
    private readonly Label updateStatus = new() { AutoSize = true, Text = "Updates not checked." };
    private WindowsReleaseObservation? availableRelease;
    private readonly Panel content = new() { Dock = DockStyle.Fill };
    private BrowserSession? session;
    private WebView2? view;
    private readonly CancellationTokenSource lifetime = new();

    public DesktopHost(Product product)
    {
        this.product = product;
        state = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Heaven", product.Id);
        Text = product.Name;
        address.AccessibleName = product.Name + " HTTPS origin";
        Width = 1160; Height = 850; MinimumSize = new Size(480, 420);
        AutoScaleMode = AutoScaleMode.Dpi;
        var toolbar = new FlowLayoutPanel { Dock = DockStyle.Top, AutoSize = true, Padding = new Padding(6), WrapContents = true };
        toolbar.Controls.AddRange(new Control[] { address, connect, back, refresh, status, checkUpdates, openRelease, updateStatus });
        Controls.Add(content); Controls.Add(toolbar);
        connect.Click += async (_, _) => await ConnectAsync();
        checkUpdates.Click += async (_, _) => await CheckForUpdateAsync();
        openRelease.Click += (_, _) => OpenReleasePage();
        back.Click += (_, _) => { if (view?.CoreWebView2?.CanGoBack == true) view.CoreWebView2.GoBack(); };
        refresh.Click += (_, _) => view?.CoreWebView2?.Reload();
        FormClosing += (_, _) => lifetime.Cancel();
        FormClosed += (_, _) => session?.Dispose();
        Shown += async (_, _) =>
        {
            // One bounded startup metadata check; no recurring process,
            // download, installation, focus change, or dependency on the backend.
            var updateCheck = CheckForUpdateAsync();
            try
            {
                var file = Path.Combine(state, "origin.txt");
                string? savedOrigin = null;
                if (File.Exists(file))
                {
                    if (new FileInfo(file).Length > 2048) throw new InvalidDataException("Saved origin is too large.");
                    savedOrigin = File.ReadAllText(file);
                }
                var startup = OriginPolicy.SelectStartupOrigin(savedOrigin, product.DefaultOrigin);
                if (startup is not null)
                {
                    address.Text = startup.Origin.AbsoluteUri;
                    // Do not persist a release default as a manual override.
                    await ConnectAsync(rememberOrigin: false);
                }
            }
            catch { if (!IsDisposed) status.Text = "Enter the approved HTTPS address."; }
            await updateCheck;
        };
    }

    private async Task CheckForUpdateAsync()
    {
        if (!checkUpdates.Enabled || lifetime.IsCancellationRequested || IsDisposed) return;
        checkUpdates.Enabled = false;
        openRelease.Enabled = false;
        availableRelease = null;
        updateStatus.Text = "Checking release metadata...";
        try
        {
            var version = typeof(Program).Assembly.GetName().Version
                ?? throw new InvalidDataException("Installed version unavailable.");
            var found = await WindowsReleaseCheck.FindAsync(version, lifetime.Token);
            if (IsDisposed || lifetime.IsCancellationRequested) return;
            availableRelease = found;
            if (found is null)
                updateStatus.Text = "No newer preview listed (v" + version.ToString(3) + ").";
            else
            {
                // Even immutable metadata is not an authenticated update package.
                updateStatus.Text = "Preview v" + found.Version.ToString(3) +
                    (found.Immutable ? " listed; signature not verified." : " listed; mutable, manual only.");
                openRelease.Enabled = true;
            }
        }
        catch
        {
            if (!IsDisposed && !lifetime.IsCancellationRequested)
                updateStatus.Text = "Update check unavailable. Retry manually.";
        }
        finally
        {
            if (!IsDisposed && !lifetime.IsCancellationRequested) checkUpdates.Enabled = true;
        }
    }

    private void OpenReleasePage()
    {
        var release = availableRelease;
        if (release is null || IsDisposed || lifetime.IsCancellationRequested) return;
        // The URL is constructed from validated canonical version components,
        // never from release prose, an API-provided URL, or the active backend.
        try { Process.Start(new ProcessStartInfo(release.ReleasePage.AbsoluteUri) { UseShellExecute = true }); }
        catch { updateStatus.Text = "Could not open the release page."; }
    }

    private async Task ConnectAsync(bool rememberOrigin = true)
    {
        if (!connect.Enabled) return;
        OriginPolicy origin;
        try { origin = OriginPolicy.Parse(address.Text.Trim()); }
        catch (ArgumentException) { status.Text = "Enter an HTTPS origin only."; return; }
        if (session != null && MessageBox.Show(this, "Reconnect and close current pages? Save any unsaved edits first.",
                product.Name, MessageBoxButtons.OKCancel) != DialogResult.OK) return;
        connect.Enabled = false;
        status.Text = "Verifying HTTPS and backend identity...";
        var pageKept = session is null ? "" : " The current page was kept.";
        BrowserSession? candidate = null;
        WebView2? candidateView = null;
        try
        {
            var revision = await BackendProbe.ReadAsync(origin, product.Repository, lifetime.Token);
            if (IsDisposed || lifetime.IsCancellationRequested) return;
            Directory.CreateDirectory(state);
            candidate = new BrowserSession(this, product.Name, origin);
            candidateView = new WebView2 { Dock = DockStyle.Fill, Visible = false };
            content.Controls.Add(candidateView);
            await candidate.InitializeAsync(candidateView, Path.Combine(state, "webview", origin.ProfileKey));
            if (IsDisposed || lifetime.IsCancellationRequested) return;
            if (!await candidate.LoadHomeAsync(candidateView, lifetime.Token))
            {
                if (!IsDisposed) status.Text = "Booksite did not load in the browser." + pageKept;
                return;
            }
            if (IsDisposed || lifetime.IsCancellationRequested) return;
            // Persist an explicit confirmed recovery choice, not the automatic
            // release default, credentials or manuscript data.
            var connectedStatus = "Backend " + revision[..12];
            if (rememberOrigin && !origin.TrySaveOverride(state))
                connectedStatus += " · Address could not be saved. Enter it again after restarting.";
            session?.Dispose();
            view?.Dispose();
            session = candidate; view = candidateView;
            candidate = null; candidateView = null;
            view.Visible = true; view.BringToFront();
            var current = view.CoreWebView2;
            current.NavigationCompleted += (_, e) =>
            {
                if (!IsDisposed && ReferenceEquals(view?.CoreWebView2, current))
                    status.Text = e.IsSuccess ? connectedStatus : "Page could not load. Reload or reconnect.";
            };
            address.Text = origin.Origin.AbsoluteUri;
            back.Enabled = refresh.Enabled = true;
            status.Text = connectedStatus;
        }
        catch (WebView2RuntimeNotFoundException) { if (!IsDisposed) status.Text = "Install the Microsoft Edge WebView2 Runtime, then reconnect."; }
        catch (HttpRequestException error) when (error.HttpRequestError == HttpRequestError.SecureConnectionError)
        {
            if (!IsDisposed) status.Text = "Windows could not verify Booksite’s HTTPS connection. Check the server name and certificate trust." + pageKept;
        }
        catch (TimeoutException) { if (!IsDisposed) status.Text = "Booksite did not finish loading." + pageKept; }
        catch { if (!IsDisposed) status.Text = "Connection failed. Check the trusted HTTPS address, certificate and server."; }
        finally
        {
            candidate?.Dispose(); candidateView?.Dispose();
            if (!IsDisposed) connect.Enabled = true;
        }
    }
}

internal sealed class BrowserSession(Form owner, string title, OriginPolicy origin) : IDisposable
{
    private readonly List<Form> popups = new();
    private CoreWebView2Environment? environment;
    private bool disposed;
    private bool externalPromptPending;

    public async Task InitializeAsync(WebView2 view, string profile)
    {
        environment = await CoreWebView2Environment.CreateAsync(userDataFolder: profile);
        await ConfigureAsync(view, false);
    }

    public async Task<bool> LoadHomeAsync(WebView2 view, CancellationToken token)
    {
        var core = view.CoreWebView2;
        var completed = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        ulong? navigation = null;
        void Navigating(object? sender, CoreWebView2NavigationStartingEventArgs args)
        {
            if (navigation is null && origin.Allows(args.Uri)) navigation = args.NavigationId;
        }
        void Navigated(object? sender, CoreWebView2NavigationCompletedEventArgs args)
        {
            if (navigation == args.NavigationId)
                completed.TrySetResult(IsUsableHome(origin, core.Source, args.IsSuccess, args.HttpStatusCode));
        }
        core.NavigationStarting += Navigating;
        core.NavigationCompleted += Navigated;
        try
        {
            core.Navigate(origin.Origin.AbsoluteUri);
            return await completed.Task.WaitAsync(TimeSpan.FromSeconds(15), token);
        }
        finally
        {
            core.NavigationStarting -= Navigating;
            core.NavigationCompleted -= Navigated;
        }
    }

    internal static bool IsUsableHome(OriginPolicy origin, string source, bool success, int status) =>
        success && status >= 200 && status < 300 && origin.Allows(source);

    private async Task ConfigureAsync(WebView2 view, bool popup)
    {
        await view.EnsureCoreWebView2Async(environment);
        var core = view.CoreWebView2;
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.IsWebMessageEnabled = false;
        core.Settings.AreDevToolsEnabled = false;
        core.NavigationStarting += (_, e) =>
        {
            if (origin.Allows(e.Uri) || (popup && e.Uri == "about:blank")) return;
            e.Cancel = true;
            if (e.IsUserInitiated && !e.IsRedirected) ConfirmExternal(e.Uri);
        };
        core.FrameNavigationStarting += (_, e) => { if (!origin.Allows(e.Uri) && e.Uri != "about:blank") e.Cancel = true; };
        core.ServerCertificateErrorDetected += (_, e) => e.Action = CoreWebView2ServerCertificateErrorAction.Cancel;
        core.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
        core.DownloadStarting += (_, e) =>
        {
            var download = e.DownloadOperation;
            if (!disposed && !popup && origin.AllowsStudioExport(download.Uri, download.MimeType,
                    download.ContentDisposition, download.TotalBytesToReceive)) return;
            e.Cancel = true;
            e.Handled = true;
        };
        core.BasicAuthenticationRequested += (_, e) => { if (!origin.Allows(e.Uri)) e.Cancel = true; };
        core.NewWindowRequested += async (_, e) =>
        {
            e.Handled = true;
            if (disposed || !e.IsUserInitiated) return;
            if (!origin.Allows(e.Uri) && e.Uri != "about:blank") { ConfirmExternal(e.Uri); return; }
            // A real same-environment child preserves POST bodies for studio previews.
            using var deferral = e.GetDeferral();
            Form? child = null;
            try
            {
                if (popups.Count >= 8) return;
                child = new Form { Text = title + " — Preview", Width = 960, Height = 740, StartPosition = FormStartPosition.CenterParent };
                var childView = new WebView2 { Dock = DockStyle.Fill };
                child.Controls.Add(childView);
                popups.Add(child);
                child.FormClosed += (_, _) => popups.Remove(child);
                child.Show(owner);
                await ConfigureAsync(childView, true);
                if (disposed || child.IsDisposed) { child.Dispose(); return; }
                e.NewWindow = childView.CoreWebView2;
            }
            catch { child?.Close(); child?.Dispose(); }
        };
    }

    private void ConfirmExternal(string address)
    {
        if (disposed || owner.IsDisposed || externalPromptPending ||
            origin.Allows(address) || !OriginPolicy.IsExternalHttps(address)) return;
        var url = new Uri(address);
        externalPromptPending = true;
        try
        {
            // WebView2 callbacks must return before opening a modal dialog.
            owner.BeginInvoke(new Action(() =>
            {
                try
                {
                    if (disposed || owner.IsDisposed) return;
                    if (MessageBox.Show(owner, "Open " + url.IdnHost + " in your default browser?", title,
                            MessageBoxButtons.OKCancel) != DialogResult.OK) return;
                    try { Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true }); }
                    catch { MessageBox.Show(owner, "Could not open the browser.", title); }
                }
                finally { externalPromptPending = false; }
            }));
        }
        catch (InvalidOperationException) { externalPromptPending = false; }
    }

    public void Dispose()
    {
        disposed = true;
        foreach (var child in popups.ToArray()) child.Close();
        popups.Clear();
    }
}
