# Heaven Booksite Windows client

Issue #96: Windows executable first. The web service remains the canonical product; the desktop client does not start a second backend, contain manuscripts or implement a new account system.

The initial approach is a Windows Forms .NET 10 self-contained x64 shell using the system Microsoft Edge WebView2 Runtime, matching the existing Heaven desktop dependency and publish patterns. Electron would bundle a second browser engine; a PWA install prompt is not an independent downloadable EXE. The shell separates product identity, origin policy, backend identity probing and browser lifecycle from Booksite's web UI. No private Toolbox implementation or internal assets are included. The WebView2 SDK/runtime remains subject to its Microsoft license and distribution terms. Review this public-safe implementation and its actual receiving tests before promoting any shared shell or packaging contracts into Toolbox.

First launch: enter the explicitly approved HTTPS Booksite origin. The client verifies uncached health and revision, enforces the chosen HTTPS origin for navigation, isolates profiles per origin, uses the system certificate store without bypasses, denies downloads and device permissions, and asks before opening an external HTTPS link. Same-origin preview windows use the same WebView2 environment; the backend retains authority over account and publication actions. This is not a general network sandbox. The owner must have an approved reachable backend with a trusted certificate. The local H1 loopback service cannot be reached from H2 merely by typing localhost. No LAN listener, DNS, root certificate installation, or public exposure is performed by this client.

Build on an approved Windows runner with .NET SDK 10.0.401 and a working NuGet restore:
```powershell
pwsh -NoProfile -File desktop/Build-Windows.ps1 -OutputDirectory "$env:TEMP\booksite-windows-candidate"
```

The output contains the versioned executable, any required published dependencies, and a manifest with source revision and SHA-256 hashes. The packaged executable runs its headless policy tests before the build succeeds. The versioned portable preview is published through the existing Booksite main verification and Windows build jobs to [GitHub Releases](https://github.com/fengie/heaven_booksite/releases). Download the Windows ZIP and SHA256SUMS.txt, verify the archive digest, extract the entire ZIP, and launch HeavenBooksite.exe. Build provenance and payload hashes do not establish Authenticode signing or installation. The production installer, integrity-protected updater/rollback integration, real WebView2 interaction/keyboard/DPI tests, H2 connectivity and physical adoption remain tracked by #96. The publisher never replaces an existing tag or release asset; bump the desktop project version for the next release.

The website and mobile app continue using the same Booksite backend. Preserve existing #93/#95. No recurring workflow or separate data store is needed.
