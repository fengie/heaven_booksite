using System.Diagnostics;
using System.Globalization;
using System.Text;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Heaven.Desktop;

internal static class WebViewExportChecks
{
    private const string Base = "https://booksite-export-fixture.test";
    private const string Review = "/studio?chapter=opening&view=alternatives&left=draft&right=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa&alternative=review-download";
    private const string SavedDraftReview = "/studio?chapter=opening&view=review-draft&alternative=review-download";
    private const string EditionReview = "/studio/novels?view=editions&left=.original&right=fixture&export=review";
    private const string Source = "/studio/novels/fixture?view=import-source";
    private sealed record Fixture(string Route, string Media, string File, string Text, bool Allow);

    private static async Task VerifyHomeNavigationAsync(BrowserSession browser, WebView2 view)
    {
        var core = view.CoreWebView2;
        var status = 200;
        var homeRequests = 0;
        void Respond(object? sender, CoreWebView2WebResourceRequestedEventArgs e)
        {
            if (new Uri(e.Request.Uri).AbsolutePath != "/")
            {
                e.Response = core.Environment.CreateWebResourceResponse(null, 404, "Not found", "");
                return;
            }
            homeRequests++;
            var html = Encoding.UTF8.GetBytes("<title>Booksite navigation fixture</title><p>Local fixture</p>");
            e.Response = core.Environment.CreateWebResourceResponse(new MemoryStream(html), status,
                status == 200 ? "OK" : "Unavailable", "Content-Type: text/html\r\nCache-Control: no-store\r\n");
        }
        core.WebResourceRequested += Respond;
        try
        {
            if (!await browser.LoadHomeAsync(view, CancellationToken.None) ||
                await core.ExecuteScriptAsync("document.title") != "\"Booksite navigation fixture\"")
                throw new InvalidOperationException("A usable hidden Booksite view did not load.");
            status = 503;
            if (await browser.LoadHomeAsync(view, CancellationToken.None) || homeRequests != 2)
                throw new InvalidOperationException("A failed Booksite response passed the reconnect check.");
        }
        finally { core.WebResourceRequested -= Respond; }
    }

    public static int Run()
    {

        using var form = new Form { ShowInTaskbar = false, Opacity = 0, StartPosition = FormStartPosition.Manual,
            Location = new Point(-32000, -32000), Size = new Size(480, 320) };
        using var view = new WebView2 { Dock = DockStyle.Fill, Visible = false };
        form.Controls.Add(view);
        string root = Directory.CreateTempSubdirectory("booksite-native-export-").FullName;
        using var browser = new BrowserSession(form, "Booksite test", OriginPolicy.Parse(Base));
        using var timeout = new System.Windows.Forms.Timer { Interval = 35000, Enabled = true };
        timeout.Tick += (_, _) => form.Close();
        var tests = new[]
        {
            new Fixture(Review, "application/json", "booksite-chapter-review.json", "{\"fixture\":true}", true),
            new Fixture(SavedDraftReview, "application/json", "booksite-saved-draft-review.json", "{\"savedDraft\":true}", true),
            new Fixture(EditionReview, "application/json", "booksite-edition-review.json", "{\"editionReview\":true}", true),
            new Fixture(EditionReview, "text/plain", "booksite-edition-review.txt", "Synthetic readable review.", true),
            new Fixture(Source, "text/plain", "booksite-import-source.txt", "Synthetic source.", true),
            new Fixture("/studio/novels/fixture?view=bulk-import-original&source=source-1",
                "application/octet-stream", "booksite-source-1.zip", "Synthetic archive bytes.", true),
            new Fixture("/studio/novels/fixture?view=bulk-import-original&source=source-2",
                "application/octet-stream", "booksite-source-1.zip", "Wrong archive identity.", false),
            new Fixture("/studio?view=draft-export", "text/plain", "booksite-saved-drafts.txt", "Synthetic saved draft.", true),
            new Fixture("/studio?view=draft-export&draftSet=current", "text/plain", "booksite-current-drafts.txt", "Synthetic current draft.", true),
            new Fixture("/read/opening?view=import-source", "text/plain", "booksite-import-source.txt", "Outside export.", false)
        };
        int exit = 10;
        Process? browserProcess = null;
        form.Shown += async (_, _) =>
        {
            try
            {
                await browser.InitializeAsync(view, Path.Combine(root, "profile"));
                var core = view.CoreWebView2;
                browserProcess = Process.GetProcessById(checked((int)core.BrowserProcessId));
                core.AddWebResourceRequestedFilter(Base + "/*", CoreWebView2WebResourceContext.All,
                    CoreWebView2WebResourceRequestSourceKinds.All);
                exit = 11;
                await VerifyHomeNavigationAsync(browser, view);
                view.Visible = true;
                for (int index = 0; index < tests.Length; index++)
                {
                    var fixture = tests[index];
                    var started = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                    var finished = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                    var bytes = Encoding.UTF8.GetBytes(fixture.Text);
                    string destination = Path.Combine(root, fixture.File);
                    void Respond(object? sender, CoreWebView2WebResourceRequestedEventArgs e)
                    {
                        var uri = new Uri(e.Request.Uri);
                        if (uri.PathAndQuery != fixture.Route)
                        {
                            e.Response = core.Environment.CreateWebResourceResponse(null, 404, "Not found", "");
                            return;
                        }
                        e.Response = core.Environment.CreateWebResourceResponse(new MemoryStream(bytes), 200, "OK",
                            "Content-Type: " + fixture.Media + "\r\nContent-Disposition: attachment; filename=\"" +
                            fixture.File + "\"\r\nContent-Length: " + bytes.Length.ToString(CultureInfo.InvariantCulture) + "\r\n");
                    }
                    void Starting(object? sender, CoreWebView2DownloadStartingEventArgs e)
                    {
                        started.TrySetResult(!e.Cancel);
                        if (e.Cancel) return;
                        e.ResultFilePath = destination;
                        e.Handled = true;
                        var download = e.DownloadOperation;
                        void ObserveCompletion()
                        {
                            var state = download.State;
                            if (state != CoreWebView2DownloadState.InProgress)
                                finished.TrySetResult(state == CoreWebView2DownloadState.Completed);
                        }
                        download.StateChanged += (_, _) => ObserveCompletion();
                        ObserveCompletion();
                    }
                    core.WebResourceRequested += Respond;
                    core.DownloadStarting += Starting;
                    try
                    {
                        // Stable stage ranges identify the failing fixture without logging paths or URLs.
                        exit = 20 + index;
                        core.Navigate(Base + fixture.Route);
                        if (await started.Task.WaitAsync(TimeSpan.FromSeconds(8)) != fixture.Allow)
                            throw new InvalidOperationException("Unexpected download decision.");
                        exit = 40 + index;
                        if (fixture.Allow && (!await finished.Task.WaitAsync(TimeSpan.FromSeconds(8)) ||
                            !File.ReadAllBytes(destination).SequenceEqual(bytes)))
                            throw new InvalidOperationException("Unexpected download bytes.");
                    }
                    finally
                    {
                        core.DownloadStarting -= Starting;
                        core.WebResourceRequested -= Respond;
                    }
                }
                exit = 0;
            }
            catch
            {
                // Preserve the failing stage for the packaged process caller.
            }
            finally { form.Close(); }
        };
        Application.Run(form);
        view.Dispose();
        using (browserProcess)
        {
            // Wait for the browser belonging to this isolated profile to
            // release its files. Never terminate or touch another profile.
            if (browserProcess is not null && !browserProcess.WaitForExit(8000)) return exit == 0 ? 60 : exit;
        }
        try { Directory.Delete(root, recursive: true); }
        catch (IOException) { return exit == 0 ? 61 : exit; }
        catch (UnauthorizedAccessException) { return exit == 0 ? 61 : exit; }
        return exit;
    }
}
