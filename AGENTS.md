# Heaven Booksite

Start with what the reader or author should be able to do and how to verify it. Keep the original issue's constraints and acceptance criteria. Choose the implementation. For example, a saved draft must reopen in the right novel after restart, even when another novel shares its chapter slug.

## Boundaries

This public repo owns the reader, author studio and delivery configuration. Only the author publishes chapters through the studio. Keep original SDH and SDH 1.1 distinct until the author reconciles them. Private story graphs and Drive manuscripts are editorial references. Never include their text, notes, private links, IDs, credentials or private findings in commits, logs or feedback.

## Reuse and proof

Choose the reader or author outcome first. Compare unmet needs, professional examples and what the current product does well. Use the reviewed Toolbox research-preflight for tools and findings. Check its help for supported options. For substantial work inspect original implementations even after a match. Compare mechanism, rights, fit, performance and recovery. A local correction with known behavior needs only proportionate evidence.

For example, use the existing Toolbox insight search on synthetic factors such as chapter length, edit distance and repeated passages. Keep author content out of projections. Verify the candidate in both saved and unsaved comparisons. Count unchanged prose shown with two distant edits, check that no edits disappear and measure the cost. Report the actual change through existing feedback. On resume stop unsafe work, block affected outcomes, isolate regressions and prioritize unrelated findings separately. Repeated failures call for independent reproduction and renewed source review before another attempt.

Run `node local-app/verify-download.mjs` after publication for the receiving check. It checks the stable ZIP and its provenance against live main. Keep the extracted editor launch and workflow checks separate.

For every change, follow the main verification run through Booksite Local publication. Compare the README download with the merged revision, verify its digest, extract it and open the editor. Record any lag or failed launch on #96 and repair it. Check unmerged work for unique behavior before retiring a branch. Preserve earlier downloads for rollback. A web image alone cannot satisfy Windows delivery.

Before substantive work, verify current authenticated `fengie/heaven-toolbox@main`, its entry and applicable training, the original Booksite issue and repo gate. Use the original issue with the [Toolbox task lookup](https://github.com/fengie/heaven-toolbox/issues/1365#issuecomment-7254752651) before selecting an implementation. Without a checkout, follow its authenticated GitHub-only route and verify both main revisions. Check compatibility with prior implementations, tests and rejected alternatives. Keep the reviewed pin in `.heaven/toolbox-subscriptions.json` separate from current guidance. If access is unavailable, record the gap and continue authorized Booksite work without assuming shared guidance is current. Keep existing gates. Only a verified controller assignment grants task and inbox access. No permissions transfer.

Run `npm test`. For UI changes run `npm run test:browser`. Check reader and studio at narrow and desktop widths in both light and dark modes. Verify the rendered theme, keyboard focus and preserved draft or reading position. Use synthetic fixtures. Check that failed saves are visible and recoverable. Record exact source, tests and actual installation or use separately. Return only independently verified generic lessons through child-feedback review with child revision, subscription pin and consulted parent revision.

Review desktop commands and the embedded page together. Keep one entry per destination across both headers, group actions by the task, and verify that the packaged app can open a secondary action and return to the library.

Test the whole user task from a clean release with no seeded data or operator shortcuts. For each advertised capability check how someone starts, finishes, returns after restart and recovers from a mistake. Exercise the visible entry point and save the missing step as a regression in the ordinary test suite. Keep intentional boundaries explicit, including invitation-only hosting and device-only accounts.
