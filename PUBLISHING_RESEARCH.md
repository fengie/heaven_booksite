# Heaven Booksite publishing and community research

Reviewed December 4, 2026. The product starts as YouHui WuGui’s home for novels, photos, illustrations, and updates. Readers should be able to find the work and discuss it. Other creators can have their own spaces without changing whose work the owner’s front page features.

## Comparable products

| Product | Observed workflow | Booksite decision |
| --- | --- | --- |
| Webnovel | Inkstone organizes author work around books and chapters and offers controls for book reviews. | Use separate addresses for novels and chapters. Keep a distinct private editing workspace and a public chapter index per novel. [Inkstone help](https://www.webnovel.com/inkstone/help/list?id=6) |
| Royal Road | Authors switch among fictions in one dashboard, save drafts, preview chapters, and can lock comments on individual chapters. | Give every novel its own chapter list and allow chapter-level discussion controls. Keep drafts out of discovery, feeds, and the sitemap. [Chapter workflow](https://www.royalroad.com/support/knowledgebase/83) · [Fiction submission](https://www.royalroad.com/support/knowledgebase/84) |
| Tapas | Authors publish novel episodes within a series. Cover and description belong to the series. | Treat the novel as a durable page with a synopsis, entry point, and table of contents. Keep manuscript publishing explicit. [Novel episode guide](https://help.tapas.io/hc/en-us/articles/1260802043849-Series-Basics-How-to-publish-a-novel-episode-on-Tapas) |
| Instagram | A publication can contain several media items. Meta also provides interaction controls such as Limits and Hidden Words. | Give posts their own permanent pages and discussion. Use an image grid on profiles with chronological browsing. Start with one image per post and author moderation. [Photo posts](https://about.fb.com/ja/news/2017/02/instagram_sharemultiple/) · [Interaction controls](https://about.fb.com/news/2021/08/protecting-our-community-from-abuse-on-instagram/) |
| ArtStation | A work is a distinct portfolio project with its own interactions. Projects can be organized into albums. | Give artwork a clear title or caption, accessible description, and shareable link. Allow a post to link back to a related novel without moving it into the chapter feed. [Projects](https://help.artstation.com/en/articles/16155182-is-it-possible-to-merge-or-split-projects) · [Albums](https://help.artstation.com/en/articles/16155183-organizing-my-projects-into-albums) |

## Product and hosting decisions

- Keep **Novels** and **Profile** as separate destinations with a common visual identity. Novel pages use typography, chapter lists, and navigation designed for sustained reading. Profiles show a bio, posts, and works by the same author. A post page is the address for its caption, image, and comments.
- Preserve every existing Shattered Dao Heart address and manuscript record. New novels use a separate scope so they can reuse familiar chapter slugs and numbers. Edition and chapter addresses seed the visual marks. The founder’s books and profiles may link to Patreon through the existing approved link configuration.
- Start with an owner account and invite-only member registration. A member can write and manage their own work, while other signed-in readers can comment. Keep account credentials and recovery information private. Allow users to remove their own contributions and the owner to moderate abusive content. Readers can browse without an account.
- Start with a flat thread below each chapter and each post. Store target identity, author identity, creation time, and moderation state. Use plain text, pagination, and per-target locking. Keep unpublished, withdrawn, or moderated items out of public reads. Exclude direct messages, algorithmic ranking, and notifications from the initial scope.
- The verified Linux Docker image and private persistent volume are the current hosting contract. Serve only published image derivatives with bounded dimensions and size, explicit MIME types, and metadata removal. The owner retains the originals. Back up novels, accounts, posts, comments, and media together. Consider private object storage and a transactional database if multiple servers or media size outgrow one volume. Production requires a real HTTPS origin and durable storage. [Image input limits](https://sharp.pixelplumbing.com/api-constructor/) · [Metadata behavior](https://sharp.pixelplumbing.com/api-output/)

## Delivery status

The first increment implements the novel shelf and owner-managed novels on the existing verified volume. The studio creates a novel and edits its chapters independently. A novel appears publicly once a chapter is explicitly published. Corresponding addresses are `/novels`, `/novels/<novel>`, and `/novels/<novel>/read/<chapter>`. The existing SDH addresses keep their original data and reading positions.

The owner profile adds a bio, text and photo posts, a chronological gallery, and individual post pages. The studio handles publication and withdrawal. It discards original upload bytes and stores the bounded WebP derivative in the private volume.

The **Photos** view on each profile brings the image grid from photo and portfolio platforms into Booksite without interrupting the chronological post feed. Each thumbnail opens the existing caption and discussion. Both views use public posts and independent pagination so text posts cannot crowd images out of the gallery.

Novel settings let creators select a cover from their recent published artwork. Booksite reuses the image and its accessible description from the profile post. Withdrawing that post removes the cover from the novel page.

The owner can select the Shattered Dao Heart front-page cover in the profile studio. The art sits inside the existing cover composition, with the placeholder restored when no cover artwork is available.

Invited members can sign in with an owner-issued access key, edit their own profile, publish photo and text posts, and comment on published chapters and posts. Creators moderate comments on their posts. Members can remove their own comments, and the site owner can moderate any discussion. The owner can replace a lost key and invalidate the account’s previous sessions. Access keys are private, generated by Booksite, and only stored as a hash. Recovery relies on the owner confirming the request before issuing a replacement.

Signing out revokes that browser session on the server. The private volume keeps the session digest and expiration so restarting the site does not restore access. Other signed-in browsers stay active.

The owner can suspend a member while reviewing published work. Suspension invalidates existing sessions and hides that member’s profile, posts, media, novels, and chapters. Published records and drafts are retained for restoration. Older comments on other people’s work remain available for individual moderation.

Invited members can also create separate novels and publish chapters in their own studios. Public novel and chapter pages attribute the creator and link back to their profile. Each novel has one creator and a unique shelf address. Creators and the site owner can close comments on a chapter or post and reopen them later. Existing comments remain visible while closed. Shared co-author editing and open registration remain outside this version. Verify private-volume backup and restore for the combined feature on the chosen production host. Keep development fixtures synthetic.
