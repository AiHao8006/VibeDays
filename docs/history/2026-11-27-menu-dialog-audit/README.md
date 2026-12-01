# Menu and dialog detail audit

Closeout: 2026-11-27, Asia/Shanghai.

A release-readiness pass went through every context menu and dialog of the frozen `local-demo-v2` demo: the timeline background, diary bubbles, project tracks and endpoints, the project list, the year heading, the sync status, Todo rows, colors and icons, visual schemes and the interface language. English and Chinese were checked at 1440 × 900, 1280 × 640 and 390 × 844 in headless Chrome, and the Classic, Canvas and Sticky notes schemes were checked too. A 150-character project name was used to check wrapping. The service, Host/Origin checks, request limits and the content security policy were also reviewed; no security change was needed.

The changes refine how things are laid out. No feature, route, data format or menu order changed.

| Area | Before | After |
| --- | --- | --- |
| Context menus | One flat list; only deletions had a divider. | Dividers also separate project actions, appearance settings, actions on this diary and optional-feature actions. The order is unchanged. |
| Merge project | “Merge … into:” was followed by an explanation and only then by the destination picker. | The picker follows the sentence directly and the explanation comes after it. It names ⌘Z on Apple keyboards and Ctrl+Z elsewhere; both keys always worked. |
| View sources | Full-width Chinese parentheses in every language, for example `VibeDays（codex）`. | The project name and a quiet source tag sit side by side. Spoken labels use the interface language’s punctuation. |
| Diary editor | Two-line fields cut off longer items, especially on narrow screens. | Where the browser supports `field-sizing`, fields fit their text (minimum three lines for the summary and two for items, maximum 45% of the viewport height). Other browsers keep the previous fixed rows. |
| Opened diary | The heading keeps a two-line clamp, so a longer summary could not be read in full. The heartbeat wave spread behind the whole detail list. | A summary that does not fit the heading appears in full above the details, as manual notes already did. The wave stays in the heading at the closed card’s size. |
| Notices | A notice from an earlier action could stay over a new dialog’s buttons for up to four seconds. | Opening a dialog clears a notice left over from an earlier action. |
| Count explanation | Source names were joined with `、` in English. | The separator follows the interface language. |
| Colors | The status said “Default color” while the section said “System assigned”. | It says “Automatic color”, matching the “Use automatic color” action. |

## Evidence

Each pair compares the same frozen demo before and after the change.

- Context menu: [before](before.menu.en.jpg), [after](after.menu.en.jpg).
- Merge: [before](before.merge.en.jpg), [after](after.merge.en.jpg).
- Sources: [before](before.sources.en.jpg), [after](after.sources.en.jpg).
- Opened diary: [before](before.expanded.en.jpg), [after](after.expanded.en.jpg).
- Narrow editor: [before](before.editor.en.narrow.jpg), [after](after.editor.en.narrow.jpg).

The browser measured the heartbeat layer of the opened card at 100px, the same as a closed card. Editor fields were 93px for a three-line summary and 70px for a two-line item on desktop. On a 390px screen a four-line item grew to 117px. No page errors were reported.

## Local checks

`node scripts/test-frontend.mjs` and `node scripts/test.mjs` pass on Linux. The two desktop-packaging checks failed on Linux before this change, because packages are built only on their own operating system (Windows or macOS). They are now skipped on other hosts, like the other platform-specific tests, and still run on Windows and macOS. New tests cover the menu dividers and their unchanged order, the merge layout and undo-key naming, the source tags and punctuation, notice clearing, the full summary of an opened diary and the heartbeat heading. These are synthetic, local and browser checks only. No personal records, model calls, GitHub round trips or native desktop launches were involved.
