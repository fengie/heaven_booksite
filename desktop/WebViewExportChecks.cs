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
    private const string Source = "/studio/novels/fixture?view=import-source";
    private sealed record Fixture(string Route, string Media, string File, string Text, bool Allow);


    public static int Run()
    {

        using var form = new Form { ShowInTaskbar = false, Opacity = 0, StartPosition = FormStartPosition.Manual,
            Location = new Point(-32000, -32000), Size = new Size(480, 320) };
        using var view = new WebView2 { Dock = DockStyle.Fill };
        form.Controls.Add(view);
        string root = Directory.CreateTempSubdirectory("booksite-native-export-").FullName;
        using var browser = new BrowserSession(form, "Booksite test", OriginPolicy.Parse(Base));
        using var timeout = new System.Windows.Forms.Timer { Interval = 35000, Enabled = true };
        timeout.Tick += (_, _) => form.Close();
        var tests = new[]
        {
            new Fixture(Review, "application/json", "booksite-chapter-review.json", "{\"fixture\":true}", true),
            new Fixture(Source, "text/plain", "booksite-import-source.txt", "Synthetic source.", true),
            new Fixture("/read/opening?view=import-source", "text/plain", "booksite-import-source.txt", "Outside export.", false)
        };
        int exit = 1;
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
                foreach (var fixture in tests)
                {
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
                        download.StateChanged += (_, _) =>
                        {
                            if (download.State != CoreWebView2DownloadState.InProgress)
                                finished.TrySetResult(download.State == CoreWebView2DownloadState.Completed);
                        };
                    }
                    core.WebResourceRequested += Respond;
                    core.DownloadStarting += Starting;
                    try
                    {
                        core.Navigate(Base + fixture.Route);
                        if (await started.Task.WaitAsync(TimeSpan.FromSeconds(8)) != fixture.Allow)
                            throw new InvalidOperationException("Unexpected download decision.");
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
            catch { exit = 1; }
            finally { form.Close(); }
        };
        Application.Run(form);
        view.Dispose();
        using (browserProcess)
        {
            // Wait for the browser belonging to this isolated profile to
            // release its files. Never terminate or touch another profile.
            if (browserProcess is not null && !browserProcess.WaitForExit(8000)) return 1;
        }
        try { Directory.Delete(root, recursive: true); }
        catch (IOException) { return 1; }
        catch (UnauthorizedAccessException) { return 1; }
        return exit;
    }
}
