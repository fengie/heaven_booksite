# Heaven Booksite Windows client

Issue #96: Windows executable first. The web service remains the canonical product; the desktop client does not start a second backend, contain manuscripts or implement a new account system.

The initial approach is a Windows Forms .NET 10 self-contained x64 shell using the system Microsoft Edge WebView2 Runtime, matching the existing Heaven desktop dependency and publish patterns. Electron would bundle a second browser engine; a PWA install prompt is not an independent downloadable EXE. The shell separates product identity, origin policy, backend identity probing and browser lifecycle from Booksite's web UI. No private Toolbox implementation or internal assets are included. The WebView2 SDK/runtime remains subject to its Microsoft license and distribution terms. Review this public-safe implementation and its actual receiving tests before promoting any shared shell or packaging contracts into Toolbox.

First launch: the client automatically connects to the release-configured HTTPS Booksite origin when one is set. Set the build address only after the approved HTTPS endpoint has passed independent-network health and identity verification under #3. The default is intentionally unset until that evidence exists; do not include private addresses or credentials in a public release. The packaged policy self-test rejects an invalid configured origin. A previously saved explicit recovery origin takes precedence. Automatic startup does not persist the release default as an override, so later verified default changes reach users who have not chosen a different origin. A manual successful connection saves the explicit choice; with the app closed, removing only `%LOCALAPPDATA%\Heaven\HeavenBooksite\origin.txt` resets that choice without deleting browser profiles or manuscript data. If neither origin is set, or a saved override is invalid, enter the explicitly approved HTTPS origin. The client verifies uncached health and revision, enforces the chosen HTTPS origin for navigation, isolates profiles per origin, uses the system certificate store without bypasses, denies device permissions and allows only the configured Booksite origin to deliver the private chapter-review JSON and imported-source text attachments, and asks before opening an external HTTPS link. Same-origin preview windows use the same WebView2 environment; the backend retains authority over account and publication actions. This is not a general network sandbox. The owner must have an approved reachable backend with a trusted certificate. The local H1 loopback service cannot be reached from H2 merely by typing localhost. No LAN listener, DNS, root certificate installation, or public exposure is performed by this client.

The app saves a manual address only after the verified site loads. It replaces the previous saved address in one operation. If Windows refuses the write, the verified site stays open for the current session and the toolbar reports that the address could not be saved.

Build on an approved Windows runner with .NET SDK 10.0.401 and a working NuGet restore:
```powershell
pwsh -NoProfile -File desktop/Build-Windows.ps1 -OutputDirectory "$env:TEMP\booksite-windows-candidate"
```

The build uses a disposable intermediate directory outside the checkout and removes it after publish. The output contains the versioned executable, any required published dependencies, and a manifest with source revision and SHA-256 hashes. The packaged executable runs its headless policy tests before the build succeeds. The versioned portable preview is published through the existing Booksite main verification and Windows build jobs to [GitHub Releases](https://github.com/fengie/heaven_booksite/releases). Download the Windows ZIP and SHA256SUMS.txt, verify the archive digest, extract the entire ZIP, and launch HeavenBooksite.exe. Build provenance and payload hashes do not establish Authenticode signing or installation. The production installer, integrity-protected updater/rollback integration, real WebView2 interaction/keyboard/DPI tests, H2 connectivity and physical adoption remain tracked by #96. The publisher never replaces an existing tag or release asset; bump the desktop project version for the next release.

### Connect the published v0.1.0 preview

Download the ZIP and `SHA256SUMS.txt` from the [v0.1.0 release](https://github.com/fengie/heaven_booksite/releases/tag/v0.1.0). Check the ZIP's SHA-256 against the checksum before extracting it. With a trusted GitHub CLI, verify the exact Windows build provenance as well:

```powershell
gh attestation verify HeavenBooksite-v0.1.0-win-x64.zip `
  --repo fengie/heaven_booksite `
  --signer-workflow fengie/heaven_booksite/.github/workflows/booksite-windows.yml `
  --source-ref refs/heads/main `
  --source-digest 743e626f091486b1827e5387d88e8f5ad1cd78fc `
  --deny-self-hosted-runners --predicate-type https://slsa.dev/provenance/v1
```

Extract the entire ZIP and open `HeavenBooksite.exe`. The v0.1.0 preview takes an approved HTTPS server address in its address field. It can use a future reachable H1 address without rebuilding the preview. Confirm that Windows trusts the certificate, browse a published chapter while signed out, and then sign in with an invited account. The packaged origin probe described below is available in newer candidates.

### Verify a Windows candidate

On a Windows desktop with the Edge WebView2 Runtime installed, run the candidate executable with **--self-test-webview-exports**. Exit code zero confirms that WebView2 accepted both approved studio attachments, saved the exact synthetic bytes, and blocked the same file from an unrelated route. The Windows candidate workflow runs this check against the exact executable before preparing its ZIP. The check uses a disposable browser profile and in-memory responses. It does not open the Booksite backend or use an author account.

For a pilot, pass `-DefaultOrigin` to the Windows build to embed the verified HTTPS endpoint without adding the address to source history. A hosted release can instead read `BOOKSITE_WINDOWS_ORIGIN` from the repository variables. Pull request builds leave the release address unset. An embedded address is visible to anyone who receives that executable. Read the address from the local owner configuration for private builds and never include credentials in it.

With a default origin, pass `-ExpectedBackendSourceSha` or set `BOOKSITE_WINDOWS_BACKEND_SHA` to the full source revision already verified at the served backend. The builder checks the packaged executable against its compiled-in address using Windows-trusted HTTPS. It requires the expected service revision and uncached anonymous Studio denial before producing the candidate manifest. The hosted release path requires a configured default. Builds without an address can still produce local and CI candidates for verification. A successful build probe is separate from the signed-in receiving test.

Verify a private connection from the receiving Windows machine before launching the app. Run the candidate from PowerShell with the approved HTTPS origin and the expected H1 source revision:

~~~powershell
$check = Start-Process -FilePath '.\HeavenBooksite.exe' -ArgumentList @('--verify-origin', $origin, $expectedSourceSha) -WindowStyle Hidden -Wait -PassThru
$check.ExitCode
~~~

Exit code 0 confirms Windows HTTPS trust, uncached health, exact backend revision, and anonymous studio denial. Codes 2, 3, 4, 5 and 6 mean invalid input, unavailable or unverified backend metadata, mismatched revision, unverified studio denial, and HTTPS trust failure respectively. This check uses no account credentials and does not save an origin or authenticate an author. Verify sign-in and an unpublished synthetic draft separately.

The desktop toolbar checks the public repository's versioned preview inventory once at startup and when you choose **Check updates**. The check is independent of the Booksite backend, sends no account credentials or manuscript data, uses a fixed HTTPS GitHub API and a 20-second overall deadline, and rejects incomplete or inconsistent release/tag and asset metadata. **Open release** is a separate manual action using the validated version to construct the official release page. An advertised preview is not a verified executable update: mutable releases remain manual-only, and immutable metadata is not signed provenance verification. No archive is downloaded, no executable is launched by the update check, and no files are replaced. Transactional install, authenticated payload verification, rollback, background polling and a persisted automatic-update setting remain required by #96; this implementation is not an exemption.

The native update staging adapter consumes the existing candidate manifest format. It validates the exact expected archive digest and source/version, bounds ZIP inventory and expansion, checks Windows path ownership, creates an isolated fresh stage with disk headroom, streams and hashes each member, and verifies the complete staged inventory again. It refuses linked paths and does not touch an installed version or browser profile. The packaged self-test exercises valid and corrupt synthetic archives, collision cases and cleanup. The existing Windows packaging job also invokes the exact candidate EXE in verification-only `--self-test-package` mode against the produced ZIP, with its exact version, source, digest and length, then removes the disposable stage. That mode never runs the staged executable or installs it. Staging proves byte integrity only, not signed publisher identity; the discovery button does not invoke staging. Activation, a real authenticated download, atomic current-version switching, rollback and installed acceptance are separate pending requirements. No automatic replacement is enabled.

For explicit release preparation, the native client now supports a verification-only command using an **already trusted, explicitly selected** GitHub CLI executable. For example, from an existing trusted PowerShell session:

~~~powershell
$gh = 'C:\Program Files\GitHub CLI\gh.exe'
$process = Start-Process -FilePath '.\HeavenBooksite.exe' -ArgumentList @(
  '--verify-release', ('"' + $gh + '"'), '0.1.0'
) -Wait -PassThru
$process.ExitCode
~~~

Use the real trusted local path, not an executable from a downloaded update. The command returns zero only after metadata/tag readback, bounded credential-free release asset downloads, exact checksum and archive verification, successful GitHub build-attestation verification, native staging and disposal of the owned workspace. A missing/untrusted verifier, unavailable authentication for the CLI, or any failed verification returns a nonzero exit code. It does not install or search for GitHub CLI, prompt for sign-in, print private provider output, launch the staged application, or change the selected installation. The explicitly selected CLI can use its existing configured authentication to retrieve attestations; the ordinary GUI never uses that credential route.

For reproducible verification of a known release, append the expected 40-character source commit and 64-character archive SHA-256 after the version. Both pins must match the observed release before any asset download or verifier invocation. The existing Windows PR job uses this form against the retained v0.1.0 public archive and the preinstalled runner GitHub CLI. It exercises the real signed download, native staging and owned cleanup without publishing or installing anything; a failed live check remains a failed verification, not a synthetic success.

The verifier is restricted to the existing repository, source commit, main ref, reusable Windows signer workflow, SLSA provenance and GitHub-hosted execution, with immutable repository and owner IDs checked in its verified certificate result. The asset reader handles direct binary responses and one HTTPS redirect to the fixed GitHub release CDN hosts. No arbitrary provider URL or redirect is followed. The temporary stage is not a reusable authorization receipt. Normal consumer trust-root provisioning and automatic activation remain outstanding; mutable previews are still manual only. See the official [release asset API](https://docs.github.com/en/rest/releases/assets#get-a-release-asset) and [attestation verifier](https://cli.github.com/manual/gh_attestation_verify) for the underlying transport and provenance contracts.

### Explicit side-by-side installation and rollback

The transaction adapter uses the same authenticated release preparation path. The explicit command accepts the already trusted GitHub CLI, version, exact source SHA and archive SHA-256:

~~~powershell
$process = Start-Process -FilePath '.\HeavenBooksite.exe' -ArgumentList @(
  '--install-release', ('"' + $gh + '"'), $version, $sourceSha, $archiveSha256
) -Wait -PassThru
$process.ExitCode
~~~

Use only the independently verified release identity and the trusted local verifier described above. The install command prepares the signed package on the target volume, promotes the checked payload into a content-addressed version directory under the separate product-owned LocalAppData\Heaven\HeavenBooksiteDesktop, verifies its complete installed inventory, and runs its bounded headless self-test without inheriting verifier credentials. Only then does it atomically select the new version with the previous identity retained. Existing versions are not overwritten. A failed or interrupted health check leaves the previous selection unchanged; a complete unselected version can be verified and reused by an identical retry. Unknown or foreign artifacts are retained for reconciliation. The transaction lock serializes cooperating writers; the local record is not a defense against a hostile process already running as the same user, nor is there a power-loss durability claim.

From a trusted executable containing this adapter, explicitly use --launch-installed to verify and launch the selected version, or --rollback-installed to verify and select its retained predecessor without launching or closing windows. A first installation has no predecessor. An ordinary install refuses an equal-version different payload or downgrade. These operations never replace the running executable, delete retained versions, change existing shortcuts, or modify the separate browser profile/origin settings. If a command reports failure after an uncertain atomic commit, reconcile the actual selection before retrying. The native CI fixture exercises the published signed v0.1.0 release, its installed self-test and selected-payload readback inside a disposable runner directory; synthetic native fixtures cover update, retry, failure, corruption, lock and rollback.

Automatic installation remains disabled, including for mutable previews. The consumer verifier/trust distribution, stable launcher and shortcut adoption, actual H2 installation/launch and old-to-new production release acceptance remain pending under #96. No new Windows release is implied by a source integration.

An installation failure returns a stage code. Code 2 means an invalid version argument. Codes 10 through 18 identify, in order, the local verifier, release identity, workspace preparation, download and checksum readback, signed provenance, package staging, activation, fixture readback, and cleanup. For a cleanup failure, reconcile the installed selection before retrying. The stage code carries no provider output, local path, or credentials.

The website and mobile app continue using the same Booksite backend. Preserve existing #93/#95. No recurring workflow or separate data store is needed.
