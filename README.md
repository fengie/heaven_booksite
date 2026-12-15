# Booksite

**[Download Booksite Local for Windows x64](https://github.com/fengie/heaven_booksite/releases/latest/download/BooksiteLocal-win-x64.zip)** · [Build status](https://github.com/fengie/heaven_booksite/actions/workflows/booksite.yml) · [Release history](https://github.com/fengie/heaven_booksite/releases)

Extract the whole ZIP to a fresh folder. Close older copies and double-click **BooksiteLocal.exe**. Keep the runtime folder beside it. No server, terminal, cloud account or LAN setup is needed. Requires Microsoft Edge WebView2. The local Windows user owns this library. Use the [local guide](local-app/README.md) for backups and recovery.

The download follows the latest verified playtest. Compare the revision in the ZIP's README.txt with main if a build is pending or failed. The legacy v0.1.0 server client is separate.

## Shattered Dao Heart

To reserve a chapter before writing, open **New chapter** and choose **Save draft** with the text blank. You can name it now or later. Studio marks it **Planned** until you save prose. A plan cannot replace an existing written draft or be published empty. Manuscript downloads omit empty versions so the file can be imported again. A planned chapter with a written preferred alternative appears in the preferred download.

You can save or preview chapter text without a title. Studio shows a numbered working label and leaves the title field blank until you name the chapter. Publishing requires a title.

**New chapter** suggests the next number after the highest draft or published chapter in this novel and an unused URL slug. You can edit both before saving. The URL stays fixed when you later change the number or title. If the highest number is 10,000, choose a number and address manually.

The author’s chapter site. Readers can browse chapters, read with adjustable text size and color, and find the author’s links. The owner studio accepts pasted text or a local `.txt` or `.md` file. Save a draft privately and use **Preview saved draft** to check its reader layout. Choose **Publish chapter** to put it online. To withdraw it, open **Take the chapter offline** and choose **Unpublish chapter**. The saved draft remains editable and can be published again. Files are read as plain text, with blank lines between paragraphs and a line of three asterisks for scene breaks.

In the studio chapter list, expand a chapter’s alternatives to compare one directly with its saved draft. The summary identifies the preferred version. Empty preferred versions are omitted from the preferred download. Search by alternative name to expand matching chapters. Archived versions remain available from **Chapter alternatives**.

After replacing a written chapter, choose **Review previous draft** to compare it with the current save. **Keep current draft** leaves both versions alone. **Save draft** restores the earlier version privately and keeps the replaced version available to switch back. Only one previous written version is kept, starting with changes made after this update. Identical saves leave it intact. Use named alternatives for longer history.

If creating a novel, publishing a new post or saving your bio or cover fails, **ERROR** shows a local reference. Dismiss it to continue editing. For an unconfirmed submission, open the check link before retrying to avoid a duplicate. The browser keeps only the latest save error’s action, reason, time and random reference when local storage is available.

With JavaScript enabled, **Save draft** and **Publish chapter** keep your chapter open if the connection breaks. A request may have reached the server even when its reply was lost. Check the saved chapter in a new tab before trying again. There is no automatic retry or offline backup. Keep the original tab open or copy your edits before closing or reloading it.

The studio chapter list flags unpublished changes on chapters that are already live. Use **Preview unsaved chapter** to see the editor’s current text and chapter opening in a separate tab. The editor keeps your changes until you save, and the reader bookmark stays with the published chapter. Use **Preview saved draft** and **View published chapter** to check the stored versions. If another studio tab saves first, the older tab rejects the update and shows its unsaved text so you can copy it. Open the latest saved chapter and reconcile the edits before submitting again.

Open **Chapter alternatives** after saving a chapter to start a named version from the current draft or an empty editor. Choose any two versions to compare. Save each alternative independently or use **Save both alternatives** when both panes are editable. To create a third draft, select passages and use **Add left selection** or **Add right selection**. Edit the assembled text under **Combine into a new alternative**, then save it under a new name. Each alternative retains the saved chapter base for reference. Choose **Prefer** to make a version the default in the comparison. Archive other alternatives to remove them from the selectors and restore them from **Archived alternatives**. These actions leave the current draft and published chapter intact. A chapter can hold up to 16 alternatives, including archived versions.

Use **Open [version name] in editor** to copy a saved alternative into the chapter editor as unsaved text. **Save draft** replaces the current private draft, and **Discard unsaved copy** returns to the comparison. The published chapter retains its current text until you explicitly publish a saved draft.

In **Start from**, you can also choose a saved alternative. The comparison opens that source beside the new branch, and **Read fork base** keeps the exact starting text even after either version is edited.

Use **Read left version** or **Read right version** to read the current text in that pane, including unsaved changes. Close the reader to resume editing in the same comparison.

If another tab saves first, open the conflict comparison to see the changed paragraphs in the latest saved text and your unsaved edit. Copy individual passages or load the full edit into its original comparison pane, then save when you are ready.

If a chapter editor save or publish attempt conflicts, Booksite reopens your submitted fields in the editor and shows the latest saved draft for comparison. **Save recovered draft** updates only the private draft. You can also discard the recovery and reopen the saved draft.

Choose **Compare current edits** to compare both open panes before saving. The browser compares the text locally and leaves both editors intact. Open **Highlighted differences in saved versions** to compare the saved paragraphs. Both views group adjacent additions, removals and rewrites. Very large unmatched sections appear as one block with both versions intact.

Use **Download saved drafts** for a private text copy of the edition’s current chapter drafts in reading order. **Download preferred versions** uses each preferred alternative where one is set and otherwise uses the current draft. Both downloads contain chapter text and headings. Alternative histories and worldbuilding stay in the studio.

Choose **Download saved draft for review** in the chapter editor, or **Share for review** in a comparison to download its two saved versions. The private JSON identifies the exact revisions. A save in another tab requires reopening the editor or comparison before downloading. Share the file with your chosen reviewer. The reviewer can read the copy without a Booksite account, and changes to the file never update the studio.

Turn on **Scroll versions together** to keep the editors at the same relative point. Editor positions and selection offsets are remembered in the current tab, including when saving or switching versions of that chapter.

Open **Saved revisions** on an alternative to read its earlier text. **Restore as new revision** returns the saved name and text while adding the replaced version to history. Include the complete chapter volume in backups so the private revision files and chapter records stay together.

In **Manage novels → Import manuscript**, choose local UTF-8 `.txt` or `.md` files or paste the text. One import accepts up to 128 chapters and 1,000,000 characters in total, with up to 180,000 characters per chapter. Use standalone Prologue or numbered chapter headings, including standard Roman numerals such as Chapter XII. Markdown headings also work. Preview every proposed chapter before creating a private novel. Text before the first heading, malformed or out-of-order numbers, duplicate chapter numbers, and empty chapters require correction. The novel retains the normalized import source, available from **Download imported source** in its private studio.

You can also choose several local chapter files in a single selection. Put an explicit heading in each file. Booksite orders complete chapter ranges in your browser and asks you to review the combined text before preview. Keep separate editions in separate imports when they use the same chapter numbers. For Google Docs, download local plain text or Markdown copies using **File → Download**. [Supported Google Docs export formats](https://developers.google.com/workspace/drive/api/guides/ref-export-formats)

Open **Reorder scenes** below the chapter text. Put a blank line on each side of a standalone `***` to separate scenes. Pick a scene and choose **Move earlier** or **Move later**. Place the cursor inside a later paragraph and use **Split before paragraph** to start another scene. Select a scene and use **Join previous scene** to remove the break while keeping the paragraph boundary. **Undo** reverses moves, splits and joins in order until you edit the prose, load a file or save. Moving scenes changes only the open editor. Use **Save draft** to keep the new order privately.

Use **Manage novels → Compare editions** to compare saved drafts from two novels you author. Select the corresponding chapters yourself, including split chapters or an unmatched passage. The comparison reads the saved revisions and does not change either edition or its published chapters.

Choose **Download selected chapters for review** for a private JSON file, or **Download readable review copy** for plain text that opens offline. Both include just those saved chapters and their revision IDs in reading order. They exclude unselected chapters, alternative history, and worldbuilding notes. Reopen the comparison if the saved text changed before export.

Name and save a reviewed chapter selection to reopen it from **Saved correspondences**. If one of the chapters changes, Booksite shows the current text and marks the correspondence as changed. Review the new comparison before saving a new correspondence.

When creating a novel, use **Start from** to fork the saved drafts of another novel you author. Each inherited chapter starts private. The fork keeps the chapter layout, alternatives, preferred version, archived versions and their saved revisions. Later edits in either edition are independent. **Preview edition base** still opens the draft saved at the fork. Posts, discussions and publication snapshots stay with the original novel.

Open **Worldbuilding** from the chapter studio to keep private lore, timeline notes and plot points. A fork inherits the saved notes and retains their original text when the author edits them. Select **Compare worldbuilding** in the edition comparison to see which inherited notes diverged or exist in only one edition.

## Author profiles and Drive

Authors can edit their own bio and publish photos, text and short videos in the [local Windows playtest](local-app/README.md#profile-playtest). Choose a tab on the reader profile to filter posts. Drive is an optional [read-only document connection](local-app/README.md#google-drive-on-this-device) with separate Google consent.

## Windows local edition

[Build and play Booksite Local](local-app/README.md) for an offline owner library with novels, drafts, posts, accounts and reading copies. On Windows, **Publish** inside this edition means publish to this device only. On a hosted site, **Download novel** saves the currently published chapter text for **Add books → Open book file...**. A reader may retain that copy after withdrawal. A cloud connection is optional and never uploads local work automatically.

## Local preview

Continue Reading saves your position in the current published chapter in this browser. When the author revises the chapter, it can follow a saved paragraph that still appears exactly once. If the paragraph is gone or repeated, Continue Reading resets to the chapter’s beginning.

Run `npm start` with Node 22 or newer. Open `http://127.0.0.1:4173`. To enable `/studio`, provide a unique random `BOOKSITE_OWNER_TOKEN` of at least 32 URL-safe characters. The username is `owner`. The preview uses a local ignored data directory by default.

Run `npm test` to verify authenticated draft and publish, safe rendering, persistence, and the stale-edit guard.

Run `npm ci`, `npx playwright install chromium --only-shell`, and `npm run test:browser` to exercise the browser file picker, draft preview, publication, and withdrawal with synthetic text. The verification workflow runs the same check with its pinned Playwright image. The serving image does not include Playwright or test data.

## Publishing multiple novels

Open **Manage novels** in the author studio to create a novel, then save or publish chapters from that novel’s editor. The public **Novels** shelf lists a novel after a chapter is published. New novels keep their own chapter addresses and drafts. Shattered Dao Heart continues to use its original chapter addresses and storage.

Open **Novel settings** from a novel’s chapter studio to correct its title or synopsis. Readers see the new details once the novel is on the shelf. Existing chapter links and discussions keep their addresses.

The [publishing and community research](PUBLISHING_RESEARCH.md) records platform comparisons, design and hosting decisions, and the implementation status for accounts, profiles, posts, artwork, and comments.

Open **Profile studio** to update the public bio or publish a caption or image. Upload a JPEG, PNG, or WebP up to 5 MB and describe it for readers using assistive technology. The studio converts it to a WebP up to 1,600 pixels per side without metadata. Visitors can select **Photos** on a profile to browse image posts and open each post’s discussion. Use **Edit post** to update a caption or image description while keeping the same image, link, and discussion. Withdrawing a post removes it from the gallery and removes its public page and image.

Booksite processes up to two new profile posts at once across the owner and member studios. If both slots are busy, readers can keep browsing and another publication can be submitted once a slot opens.

Use **Related novel** when publishing or editing a profile post to link to one of your published novels. The post stays available if all chapters of that novel are unpublished, and the link is hidden until a chapter is public again.

Use **Invite a reader** in the studio to create an account. Send the displayed handle and access key privately. Signed-in members can edit their own profiles and posts and comment on published posts and chapters. Members may remove their own comments, post authors may moderate their post discussions, and the owner may moderate any discussion. If someone loses a key, confirm their identity before using the studio’s key reset. Reset ends the previous sessions and replaces the lost key.

Members can also choose **Manage novels** from their account to create a novel and publish chapters under their own name. Their public profile lists published novels. Creators and the site owner can close or reopen comments on individual published chapters and posts. Existing comments stay readable while a discussion is closed.

The owner can suspend or restore a member from **Invite a reader**. Suspension signs the member out and hides their profile, photos, posts, novels, and chapters. It preserves drafts and published records, so restoring the account makes its published work visible again. Previous sessions stay signed out.

## Book design review

The reader and private preview offer Regular, Large, and Largest text. Choose Paper or Ink, or follow the device’s light or dark setting. Both choices carry across chapter navigation. With JavaScript disabled, the reader uses the regular size and follows the device’s palette.

The ink and paper palette, restrained seal-red accent, and empty art well leave room for the author’s drawing. The three compositions use the same hierarchy, links, and synthetic chapter. Run `node review-cover.mjs paper` or `node review-cover.mjs ink` to produce a self-contained desktop and phone review sheet. CI attaches both sheets to the exact checkout. The browser checks compare rendered text contrast in both palettes.

The reader and offline review use the same locally bundled Newsreader Regular 16pt font for serif titles and prose. The font and its SIL Open Font License are copied unmodified from the [pinned Production Type source](https://github.com/productiontype/Newsreader/tree/cfcb4f7af0e52c25e8df2a2431814c8e5fe2e155). The review includes the license and embeds the font so it also renders offline.

The current folio choice pairs a left-aligned opening page with a portrait illustration well, a binding rule, and the book’s red 心 seal. The landscape scroll gives artwork more horizontal space and centers its seal on the lower edge. The colophon gives artwork the first visual position on desktop and places its seal at the upper left. The project seed only orders them for review. The published composition is an explicit choice in `cover-design.mjs`.

The [design transfer manifest](.heaven/design-transfer.json) records the exact Toolbox revision and Git blob for the shared ranking helper. Booksite tests check the copied bytes. To update the helper, use Toolbox’s reviewed public-child transfer preflight and rerun the Booksite browser comparisons.

Chapter openings use the same paper, ink, and seal-red palette. By default, the prologue uses the centered inscription. Each other chapter receives a margin, inscription, or register opening from its public address and the edition seed. Editing manuscript text or renumbering a regular chapter leaves its opening stable. The draft preview and published reader share the same composition and reading controls. Only the published reader updates the continue-reading link.

In the studio, **Chapter opening** defaults to **Automatic**. **Compare chapter openings** shows Margin, Inscription, and Register with the current title and chapter number. Choose a layout from its preview or the dropdown, then save and preview the choice in private. Publication applies it to the chapter and its chapter-index mark. Select **Automatic** to return to the edition’s default.

The review sheet compares all three chapter openings using an identical synthetic title and body. It also shows how the chapter index repeats each opening as a small printer’s mark. Readers can filter the index by title or chapter number, and the full list is available with JavaScript disabled. For another publication, reuse the stable variant selector and the comparison method with authored layouts appropriate to that publication. Local checks cover the distinct desktop compositions, narrow-screen reflow, reading controls, and draft-to-published consistency.

In the studio, select **Reserve space for a chapter illustration** to add a landscape frame just before the prose. The private preview shows the same frame and folio mark readers see after publication. Clear the checkbox and publish again to remove the frame.

Chapters with more than one scene have a collapsible scene index in the reader and draft preview. The jump links carry the chapter’s folio mark and focus the scene’s first paragraph, including with JavaScript disabled. Public links use the same revision-specific passage targets as Continue Reading. The divider at each break echoes its chapter opening. Margin uses a ruled end, Inscription a diamond, and Register an outlined seal. The Paper and Ink review sheets show all three on phones and desktops.

Continue Reading appears on the home page and chapter index when the reader has a saved position in a published chapter. The index uses the chapter’s own folio mark and title.

## Deployment configuration

The Toolbox source policy covers fast-forward updates to managed checkouts. The web application has a separate deployment contract in `.heaven/app-update-policy.json`. The signed archive is ready for import on a suitable host. Serving it requires a host with HTTPS and persistent private chapter storage.

The main-branch workflow tests the reloaded image archive, attests the archive, and links to the download in its run summary. Set `BOOKSITE_SHA` to that run's full source revision and verify the downloaded file before importing it on a Linux amd64 Docker host:

```bash
node scripts/import-verified-image.mjs booksite-image.tar.gz "$BOOKSITE_SHA"
```

The import command verifies a private staged copy before loading it, then checks the loaded image's source labels. Deploy the printed tag `heaven-booksite:sha-$BOOKSITE_SHA`. Preserve the previous verified archive for rollback before the Actions artifact expires. The workflow never receives chapter data or the studio token.

For the first Docker Compose deployment, set `BOOKSITE_CHAPTER_VOLUME` to a prepared private Docker volume writable by the image's Node user (UID and GID 1000). Set `BOOKSITE_ORIGIN` to the public HTTPS origin and inject `BOOKSITE_OWNER_TOKEN` from the host's secret store. Point the host's HTTPS reverse proxy at `127.0.0.1:4173`, or set `BOOKSITE_PORT` to the chosen loopback port and update the proxy.

With authenticated GitHub CLI on the Linux Compose host, resolve and stage the exact successful `main` build and run the HTTPS-verified rollout in one command. Use an archive directory owned by the deployment account with mode `0700`.

```bash
node scripts/rollout-main.mjs "$BOOKSITE_ARCHIVE_DIRECTORY" --initial
node scripts/rollout-main.mjs "$BOOKSITE_ARCHIVE_DIRECTORY"
```

Use the first command for a fresh project and the second to converge an existing installation. The second reads the installed revision from the configured loopback backend and requires the archive retained by that rollout. You can also pass the expected previous revision explicitly as the second argument. When the installed revision already matches `main`, the command checks the retained signed archive, running image, configured origin, volume and HTTPS health without replacing the container. For a newer release, Compose verifies the previous deployment before replacement. Both commands keep the selected archive for the next rollout and check its attestation before importing it. A build for an older source never substitutes for a pending or failed build of current `main`. For an explicitly selected archived revision, use the commands below.

```bash
bash scripts/rollout-compose.sh --verify-https --initial booksite-image.tar.gz "$BOOKSITE_SHA"
```

The initial deployment verifies and imports the signed archive, refuses a project that already has a Booksite container, and verifies the running image, chapter volume, health, exact revision, and studio challenge on loopback. With `--verify-https`, the rollout also checks health, revision, and anonymous studio refusal through the configured public HTTPS origin. If verification fails, inspect the project and preserve the chapter volume. Reuse the same project and external volume for subsequent rollouts. The standalone backend check is also available on the host.

```bash
node scripts/check-deployed-revision.mjs "http://127.0.0.1:${BOOKSITE_PORT:-4173}" "$BOOKSITE_SHA" --check-backend
```

Both rollout checks use no credentials. Omit `--verify-https` only when preparing or rehearsing the backend. Verify the public HTTPS origin before treating that backend as deployed.

For a version-only rollout of an existing Compose installation, keep both signed archives and run the replacement from the host checkout. Use the same configured origin, secret, loopback port, and chapter volume as the running service. Set `BOOKSITE_COMPOSE_PROJECT` only if that service uses a Compose project name other than `heaven-booksite`.

```bash
bash scripts/rollout-compose.sh --verify-https candidate-image.tar.gz "$BOOKSITE_SHA" previous-image.tar.gz "$PREVIOUS_SHA"
```

The command verifies both archives and the currently running release before replacing the container. Run it under the same deployment account so all checkouts share locks for the Compose project and private chapter volume. Both rollout modes refuse a volume mounted by another running container. With `--verify-https`, the command checks the public route before switching, after the switch, and after rollback if the new release fails. Verify authenticated draft access and storage recovery separately.

Build the Docker image from the reviewed checkout with `docker build --build-arg "BOOKSITE_SOURCE_SHA=$(git rev-parse HEAD)" -t heaven-booksite .`. The image runs as the unprivileged Node user and carries the built revision in its OCI label and `/version.json`. Set `PORT` to the service port and set `BOOKSITE_ORIGIN` to its exact HTTPS origin. Mount a persistent private directory writable by the app user at `/data`. Provide `BOOKSITE_OWNER_TOKEN` through the host’s secret store. Set `BOOKSITE_AUTHOR_URL` and `BOOKSITE_PATREON_URL` to approved HTTPS links. The Patreon link appears when configured. The `/healthz` endpoint supports the host’s HTTP check.

Mount the persistent directory directly at `/data` and run the image with a read-only root filesystem. The image refuses to start with no chapter mount, a read-only chapter mount, or an in-memory chapter mount. Verify the host's storage retention and backups separately. Keep one serving instance on the chapter mount and stop parallel writers during a deployment or import. Restore the previous application image separately from the manuscript data when rolling back. Check the served revision, a public chapter route, and an owner-only draft flow after deployment.

Booksite keeps its chapter metadata index in memory and updates it when the studio saves. Stop the serving instance for file-level imports or restores and restart it with the updated volume. Health stays unavailable until the directory is accessible and Booksite can load the chapter index from that volume.

Expose the author studio only through the configured HTTPS origin. When using a reverse proxy, keep the backend HTTP listener private and terminate TLS at the proxy. The local HTTP exception is only for a source checkout bound to loopback.

With a configured HTTPS origin, Booksite advertises `/sitemap.xml` in `/robots.txt`. The sitemap contains the public landing pages and currently published chapter URLs. Withdrawn chapters disappear on the next request. The author studio stays private and loopback previews do not advertise a sitemap.

From outside the host, run `node scripts/check-deployed-revision.mjs "$BOOKSITE_ORIGIN" "$BOOKSITE_SHA"` to confirm HTTPS health, the exact served revision, and the anonymous studio refusal. Append `--check-public` with a known published slug in `BOOKSITE_PROBE_PUBLIC` to verify that its reader route serves HTML over an anonymous HEAD request. Neither check needs a studio token.

Append `--check-studio` with the exact HTTPS address in `BOOKSITE_ORIGIN` and the runtime credential in `BOOKSITE_OWNER_TOKEN` through a trusted environment to verify owner access. After the anonymous checks, the verifier sends one authenticated HEAD request to the studio at that address and reports whether it returns private, uncached HTML. This requires no draft slug and reads no manuscript body.

To verify a **saved, unpublished synthetic draft**, append `--check-draft` and supply the draft slug in `BOOKSITE_PROBE_DRAFT` and the runtime owner token in `BOOKSITE_OWNER_TOKEN` through a trusted environment. The command compares the address with `BOOKSITE_ORIGIN`, confirms the deployed revision and anonymous boundaries, then makes an authenticated HEAD request to the exact origin. The report contains no manuscript data, slug, or token. Verify storage retention, backup restoration, and rollback through the host separately.

Run `bash scripts/smoke-image.sh heaven-booksite "$(git rev-parse HEAD)"` after building on Linux with Docker. The verification job uses the same smoke test to exercise the reported source revision, studio access, volume retention, and backup restore. It restores a synthetic chapter, a private draft, an independent edition with inherited alternative history, and a suspended account with a published novel, photo, and closed discussion to a fresh volume. It checks that suspension still hides the member’s work and blocks sign-in. After the owner restores the account, the old session stays invalid, the comment and photo return, and the author can reopen the discussion.

After importing both release archives with `import-verified-image.mjs`, rehearse a rollback with the two immutable image tags and their exact revisions:

```bash
bash scripts/smoke-image.sh "heaven-booksite:sha-$BOOKSITE_SHA" "$BOOKSITE_SHA" \
  "heaven-booksite:sha-$PREVIOUS_SHA" "$PREVIOUS_SHA"
```

The rehearsal writes a synthetic published chapter and private draft with the candidate and restores a backup to a fresh volume. Compose then verifies the candidate, rolls back to the previous image, and returns to the candidate on that same restored volume. Each replacement verifies the served revision and reads both chapter versions. Use the result as compatibility evidence alongside the actual host rollback checks.

The image workflow runs the deployment check against the reloaded Docker image through a loopback HTTPS reverse proxy. A disposable certificate and chapter volume let the check verify the served revision, studio origin enforcement, and owner-only preview before the archive is attested.

Production backups contain unpublished drafts. Use a new archive path in a private directory with mode `0700`. Keep the existing project, origin, volume and studio credential configured.

```sh
bash scripts/rollout-compose.sh --backup \
  "$ARCHIVE_DIRECTORY/booksite-image-$INSTALLED_SHA.tar.gz" "$INSTALLED_SHA" \
  "$PRIVATE_BACKUP_DIRECTORY/chapters-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
```

The command verifies the running release, briefly stops Booksite for a consistent copy, and verifies HTTPS after restarting it. It resumes the service if the archive fails and keeps an existing backup at the requested path. Store a copy with your host’s private encryption and retention controls. Rehearse restoring your trusted archive to a fresh private volume with directory permissions `0700` and chapter file permissions `0600` for the application user (UID 1000 in the Docker image). Preserve the original volume while validating the restored reader and studio. If only an application rollout fails, roll back the image and retain the current chapter volume.

On Railway, attach a private volume at `/data`, set `RAILWAY_RUN_UID=0` for volume initialization, and use `/healthz` as the deployment health check. Booksite grants its application user access to the dedicated mount when it starts root-owned, then drops root before serving. A GitHub-triggered Railway build uses its commit SHA for the image revision. Keep `BOOKSITE_ORIGIN` set to the service's exact HTTPS origin and store the owner token as a secret.

The repository contains no manuscript data. The edition and chapter release schedule belong to the author. Illustration frames are reserved for the author’s art.

Before serving a restored backup, rotate the owner token and recreate Booksite so it invalidates sessions restored from the snapshot. Reconcile any member key resets and suspensions made after the backup before reopening sign-in. [Secure hosting and recovery](docs/secure-app-hosting.md#set-up-the-https-ingress-and-storage)

### Self-hosting on an existing Linux machine

Booksite can run on an owned Linux machine with Docker Compose and a private volume. The same setup works with Docker Engine in a running WSL2 distribution. The [local Caddy configuration](deploy/Caddyfile.local) serves the reader and studio at `https://localhost:14443`. Caddy and Booksite listen on loopback, and Caddy stores its local certificate authority in its own volume. Booksite needs no hosted application service. Docker restarts the application when the engine starts unless the application was deliberately stopped. On WSL2, verify that the distribution and Docker start after a Windows reboot if you need unattended availability. See [WSL networking](https://learn.microsoft.com/en-us/windows/wsl/networking) and [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https).

Start the local TLS proxy from the repository checkout. The host-network option lets the Linux container reach the loopback Booksite backend. Keep the two named volumes for the proxy between replacements.

```sh
docker run -d --name heaven-booksite-local-tls --restart unless-stopped --network host \
  --cap-drop ALL --security-opt no-new-privileges --read-only \
  --mount type=bind,src="$PWD/deploy/Caddyfile.local",dst=/etc/caddy/Caddyfile,readonly \
  --mount type=volume,src=heaven-booksite-local-tls-data,dst=/data \
  --mount type=volume,src=heaven-booksite-local-tls-config,dst=/config \
  caddy@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
```

Set `BOOKSITE_PORT=14173` and `BOOKSITE_ORIGIN=https://localhost:14443` before the signed rollout above. Read the studio token from the host’s private secret store. For the rollout and subsequent command-line checks, copy Caddy’s public root certificate from `/data/caddy/pki/authorities/local/root.crt` in the proxy container and set `NODE_EXTRA_CA_CERTS` to that file. Trust only the root from this installation when setting up a local browser. Keep the TLS data volume private because it contains the signing key.

For public readers, use a public hostname that routes to your TLS proxy. Point the proxy at Booksite’s loopback port and keep the old route available during the move. Router and firewall rules should forward only the proxy’s ports. An outbound tunnel is an alternative when the ISP blocks inbound connections. Keep the studio credential and manuscript volume on your machine.

The owner’s local Booksite runs in Ubuntu under WSL2 on Heaven1 (Windows host `HEAVEN`). A host updater that selects a verified source revision can pass `--expected-main "$SELECTED_SHA"` to `scripts/rollout-main.mjs`. The rollout requires that exact GitHub main revision before preparing the signed archive and rechecks main before changing the service. The existing release verification, local HTTPS check, and rollback still apply. The option is also available for an operator-run deployment.

The Toolbox repository updater can call `scripts/Apply-BooksiteH1.ps1` and `scripts/Test-BooksiteH1.ps1` with its checked-out main revision. These entry points use the existing Ubuntu distribution, private release store, volume and local HTTPS proxy. Keep the loopback proxy available when connecting a public domain. The adapter preserves the origin already configured by the signed cutover and checks it alongside the local endpoints without the studio credential. After a signed rollout, it records the verified revision, origin, image and running container in the private host directory. It reuses that receipt only when those identities and endpoint checks match. Registration is managed by Toolbox.

Use a private release directory for each deployment, including when restoring an older updater. The H1 updater binds the directory to its Compose project and chapter volume before opening the archives. It moves an attested download into a private slot in `managed-images`, then hard-links it to the original pathname for older updaters. A retry can verify and finish publishing the prepared archive without downloading it again. Both names share one allocation. After a verified replacement, cleanup can retire superseded enrolled archives while keeping the running release, its rollback archive, pre-existing archives, and downloads that have yet to serve. Chapter backups follow the separate backup procedure above.

If the normal pending archive fails attestation on retry, the updater preserves it and verifies a fresh download for the same exact revision in a separate recovery slot. A failed replacement leaves the previous release in service. The recovery slot is limited to one archive per revision and must pass its own attestation on subsequent retries.

Once both HTTPS routes reach the running site, switch its configured origin using the already installed signed archive and full revision. Keep the same Compose project, studio credential, backend port and volume.

```sh
BOOKSITE_ORIGIN=https://books.example.com bash scripts/rollout-compose.sh --change-origin \
  "$ARCHIVE_DIRECTORY/booksite-image-$INSTALLED_SHA.tar.gz" "$INSTALLED_SHA" https://localhost:14443
```

The command authenticates the archive and checks both routes before changing the origin. After replacement it verifies the container configuration and the sitemap address advertised in `/robots.txt`. If verification fails, it restores and verifies the previous origin. Keep certificate verification enabled for both routes. From outside your network, run the HTTPS revision check with `--check-canonical` and check account and studio access on the new hostname. Users may need to sign in again because cookies are scoped to the hostname.

## Install Booksite on a phone or computer

Open `/install` on the Booksite address and follow the browser's install controls. The installed app uses the same H1 server and private Docker volume for novels, chapters, accounts, comments, and photo uploads. It needs a connection to H1. Booksite uses a root-relative manifest and app icons, so the same build runs on localhost, a private network address, or a later public domain. An install belongs to its original address. After a hostname switch, install from the new address and sign in again.

On Windows, Chrome and Edge offer installation. On Android, use Chrome’s app menu. On iPhone or iPad, use Safari’s Add to Home Screen and Open as Web App. See [MDN's installability guide](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Guides/Making_PWAs_installable) and [Apple's Safari instructions](https://support.apple.com/guide/iphone/bookmark-a-website-iph42ab2f3a7/ios).

In browsers that support app-icon shortcuts, the installed icon offers direct
links to chapters, novels and the author profile on the same Booksite server.
[Web app shortcut support](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest/Reference/shortcuts)

### Connect H2 directly to H1 over the private network

Keep the H1 application and database in the existing Compose project. When ready to enable private access, assign a stable H1 LAN address and configure a private hostname that both Windows machines can resolve to it. Run a separate Caddy listener on Windows H1 using [the LAN configuration](deploy/Caddyfile.lan) and set `BOOKSITE_LAN_HOSTNAME` and `BOOKSITE_LAN_ADDRESS` to those values. The listener binds only to that interface. Limit inbound TCP 443 in the Windows firewall to H2 and any other intended clients. The proxy reaches the existing backend at `127.0.0.1:14173`. Keep the WSL localhost listener and proxy available to the inherited updater. Confirm the Windows proxy can reach the backend before continuing.

Install the LAN proxy's verified public root certificate on H1 and authorized clients for the private hostname. On H1, supply both proxy roots to the deployment verifier. Once the LAN HTTPS route serves the running revision, use the origin-change command above with the LAN HTTPS origin to make it Booksite's configured address. The app's form submissions require this exact origin. Open the LAN `/install` page on H2, install it from the browser, and verify reading, studio sign-in, and saving an unpublished test draft there. Origin changes continue using the same H1 chapter volume.

### Connect the app directly to H1 over the internet

For a domain-free pilot, use the [direct IPv4 hosting procedure](docs/secure-app-hosting.md#direct-ipv4-hosting-on-h1). Guests and invited members use the trusted HTTPS endpoint. Owner Studio stays on the local H1 listener, and both Booksite backend ports remain on loopback. A Windows release can include the verified address at build time.

### Attach a public domain later

Keep the LAN route private until you have the domain and its TLS ingress. Configure the chosen domain to reach the H1 reverse proxy, then use the same signed origin-change command to set the public HTTPS address. Verify both the installed revision and `/install` from a separate network before offering the install link. Treat the public HTTPS address as the canonical address after the switch.

## Toolbox inheritance

The child declares its exact Toolbox subscription in `.heaven/toolbox-subscriptions.json`. The inherited `release.autoupdate` capability generates the web application contract in `.heaven/app-update-policy.json`. Use the pinned parent App Platform to validate and plan `booksite.app.json`. The public child owns its read-only workflow. It tests the application, builds the exact checkout, and verifies the running image and revision. Toolbox registration and provider rollout require their own evidence. Public feedback may describe the publishing workflow and verification method without disclosing manuscript content or private references.
