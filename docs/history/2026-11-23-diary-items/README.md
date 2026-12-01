# Diary summary and item editing

The expanded diary now presents one numbered list below its condensed overall summary. Each item ends with its source in parentheses, including a single endpoint. The former merged/category/source-original sections no longer repeat the same work. Direct editing uses one summary input and one input for every item, with add/remove controls and read-only source captions. Literal newlines stay inside their item.

## Content and persistence contract

The overall summary and the detail list have independent lengths. Each item has a stable ID, exact text, verified source-member keys and a server-maintained `user_modified` flag. A client cannot assign its own protection flag or change an existing item's provenance. New human items receive server-generated IDs and human attribution. Saving records whether the summary itself was changed, independently of detail changes; that protection remains cumulative. Legacy human content keeps conservative protection.

User-modified or added items retain their exact text, identity, order and provenance during integration. New source facts are added against the saved source baseline. A changed summary stays verbatim and only receives summaries of new facts. If the summary was not changed, the next full refresh regenerates it from the effective item list even without new raw records. An empty list produces an empty generated summary, while brief-only new sources become attributed items first. The effective list also supplies legacy reader fields, so history and optional consumers see the same protected content.

Direct edits and manual diaries now live at `published/bubble-edits.json` and `published/manual-records.json`, beside generated `published/sources/` and `published/integrated/` diaries. Readers merge stamped old/new locations; model-free synchronization moves the two exact human-content files to their canonical paths with validation, concurrent-edit preservation and undo intact. Other preferences and project decisions remain under `user-behavior/`. No personal data migration or diary upload was performed for this development task.

Regression coverage includes deleted facts moving between old categories or endpoints, reduction output repeating removed baseline facts, source-synopsis rewrites with no new details, brief-only sources, item-only refresh reuse, new dates, edits during inference, chained project merges and compensating undo.

## Local verification

The final frontend entrypoint `node scripts/test-frontend.mjs --test-concurrency=4` passed **717/717** tests. `node scripts/check-boundaries.mjs` passed (269 runtime source files). All model/integration tests use synthetic model dependencies and receipts, and Git round trips use isolated local repositories; these checks are not evidence of real inference or a personal GitHub data round trip.

The complete project entrypoint `node scripts/test.mjs --test-concurrency=4` ran 2,324 tests: 2,318 passed, two platform cases were skipped and four initially failed. Two failures were assertions for the superseded source-label/old-synopsis behavior; those assertions were updated to the requested semantics. Two process-start/checkpoint timing failures passed a separate serial rerun of `desktop-control` and `interruption-recovery` (**4/4**). The final stable backend rerun of bubble edits, diary items/increments, display labels, project merges, integration, central records and summary storage passed **164/164**, including both updated assertions. The full project command was not repeated after those focused reruns; no unresolved failing case remains from that run.

The existing installation was verified idle with completed synchronization, then restarted through its authenticated native service control. The replacement owner was confirmed running at the same loopback address; health and the new shared-item/editor/list assets returned HTTP 200 and the expected new contracts. This verifies service loading, not a personal browser refresh or real model inference. No diary refresh, collection or personal data synchronization was requested, and hosted CI was not dispatched.

`node --test tests/bubble-actions.test.mjs tests/diary-source-labels.test.mjs tests/web-app.test.mjs tests/manual-actions.test.mjs` passed all 203 tests before the additional bilingual editor scenario. The final `bubble-actions` and `diary-source-labels` focused run passed all 30 tests, including the new dynamic editor in English/Chinese at 1200/390-pixel synthetic widths. These browser-free tests exercise the production frontend module with synthetic transports and cover independent item inputs, stable identity and provenance, add/remove, literal multiline content, conflicts, retry, read-only access, busy states, keyboard access, reading restoration and late initial reads. A replacement fact at an old preview position cannot inherit a pending human correction; deleted preview identities stay deleted while new facts remain visible.

The maintained `scripts/capture-demo.mjs` acceptance workflow was updated to exercise the dynamic inputs, multiline edits, item addition/removal, saved human attribution and undo. That browser workflow was not executed during this task.

## Actual browser evidence

The screenshots below are real Microsoft Edge renders from the frozen `local-demo-v2` dataset in an independent loopback demo service. They were captured through Computer Use and cropped only to remove the browser title/address/bookmark bars; application pixels were not changed. The capture contains fictional Local Knowledge Base CLI material and a disposable synthetic edit. The mouse pointer and blue click highlight belong to the capture environment.

| File | Observed state |
| --- | --- |
| [items.en.desktop.png](items.en.desktop.png) | English desktop summary with one numbered, sourced list; cropped application image is 1091 × 435 pixels at the observed 80% site zoom. |
| [editor.en.desktop.png](editor.en.desktop.png) | Reopened editor after a successful save: unchanged summary and a corrected first item retaining two lines and its source; the remaining inputs and add button are reached by scrolling the content pane. |
| [items.en.narrow.png](items.en.narrow.png) | English narrow CSS layout in a restored 739-pixel browser window at 125% site zoom; cropped application image is 692 × 276 pixels. This is a short narrow viewport, not a 390 × 844 mobile capture. |

The English desktop browser check changed the first item to two lines, removed another item, added a two-line human item, saved successfully and reopened the editor. The effective numbered list retained the original `(codex)` attribution on the correction and displayed `(user)` on the new human item. The English narrow check verified the numbered list and keyboard navigation to direct editing.

The short narrow viewport exposed a fixed-header/footer layout that could leave no room for the editor body. The final CSS uses a fully scrolling editor below a 480-pixel CSS viewport height. Computer Use was stopped by its URL-confidence policy before that CSS change could be reloaded and visually verified. Chinese pixel checks, precise 390 × 844 captures and the final short-viewport render remain unverified. The safety stop was respected; no alternative UI automation was used to bypass it. No personal diary, real model call, diary upload or hosted CI supplied this evidence.
