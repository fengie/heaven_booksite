# Shattered Dao Heart

The author’s chapter site. Readers can browse chapters, read with adjustable text size and color, and find the author’s links. The owner studio accepts pasted text or a local `.txt` or `.md` file. Save a draft privately, then choose **Publish chapter** when it is ready. Files are read as plain text, with blank lines between paragraphs and a line of three asterisks for scene breaks.

## Local preview

Run `npm start` with Node 22 or newer. Open `http://127.0.0.1:4173`. To enable `/studio`, provide a unique random `BOOKSITE_OWNER_TOKEN` of at least 32 URL-safe characters. The username is `owner`. The preview uses a local ignored data directory by default.

Run `npm test` to verify authenticated draft and publish, safe rendering, persistence, and the stale-edit guard.

## Deployment configuration

Build the Docker image from the reviewed checkout with `docker build --build-arg "BOOKSITE_SOURCE_SHA=$(git rev-parse HEAD)" -t heaven-booksite .`. The image runs as the unprivileged Node user and carries the built revision in its OCI label and `/version.json`. Set `PORT` to the service port and set `BOOKSITE_ORIGIN` to its exact HTTPS origin. Mount a persistent private directory writable by the app user at `/data`. Provide `BOOKSITE_OWNER_TOKEN` through the host’s secret store. Set `BOOKSITE_AUTHOR_URL` and `BOOKSITE_PATREON_URL` to approved HTTPS links. The Patreon link appears when configured. The `/healthz` endpoint supports the host’s HTTP check.

Keep one serving instance on the storage mount. Stop parallel writers during a deployment or import. Back up the chapter directory before deploying. Rollback restores the previous application image separately from the manuscript data. Check the served revision, a public chapter route, and an owner-only draft flow after deployment.

The repository contains no manuscript data. The edition and chapter release schedule belong to the author. Illustration frames are reserved for the author’s art.

## Toolbox inheritance

The child declares its exact Toolbox subscription in `.heaven/toolbox-subscriptions.json`. The inherited `release.autoupdate` capability generates the web application contract in `.heaven/app-update-policy.json`. Use the pinned parent App Platform to validate and plan `booksite.app.json`. The public child owns its read-only workflow. It tests the application, builds the exact checkout, and verifies the running image and revision. Toolbox registration and provider rollout require their own evidence. Public feedback may describe the publishing workflow and verification method without disclosing manuscript content or private references.
