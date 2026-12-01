# New diary summary and detail consistency

Previously, New diary offered one unstructured text box while direct editing already used a summary and numbered details. A person could not create the same structure they were reading and editing. Creation now reuses those editor controls, including multiline items, numbering, user attribution, add/remove actions and a separately scrolling form with a fixed footer.

The creation API persists ordered items with server-issued stable user IDs and human protection markers. Existing categorized manual records remain readable. Creation retains its required summary, atomic first-diary/project write, revision checks, draft protection and undo behavior. Empty detail rows are omitted by the form; summary-only creation remains supported.

## Verification

- Focused regression: 169 tests passed across manual actions/records, bubble actions/edits, editing HTTP APIs, demo service, diary increments and central integration. New cases cover exact text, independent duplicate items, add/remove and numbering, delayed reads, project switching, failed saves, conflict reload, IME and keyboard saves, duplicate submissions, malformed/forged items, compatibility, all display readers, editing/deletion undo, and a model-free local Git transfer followed by editing on another synthetic device.
- Full project: `node scripts/test.mjs --test-concurrency=4 --test-reporter=spec` completed with 2462 passing, zero failing and three skipped tests (2465 total). The skips are a Windows account's unavailable file-link capability and two platform-specific cases for Linux runtime guidance and executable permissions.
- Rendered browser: Edge passed Chinese and English at 1280 × 800 and 390 × 844. All four scenarios verified creation, item removal/renumbering, Escape draft protection, keyboard save, saved item display, editing with stable IDs, search, a fixed Save footer for ten items, untouched personal local storage and demo reload reset. No page errors or forbidden external/model/sync requests were observed. All four screenshots were visually inspected.
- `node scripts/check-boundaries.mjs` passed; `git diff --check` passed.
- Browser acceptance is reproducible with `node scripts/check-new-diary.mjs`. Supply `AIDIARY_PLAYWRIGHT_MODULE` for an existing Playwright installation and, optionally, `AIDIARY_BROWSER_CHANNEL`. It starts the real isolated demo, blocks external/model/sync requests, and preserves personal browser storage. Evidence uses frozen demo material and synthetic user text.
- No personal collection, inference or diary synchronization was performed. Hosted CI was not dispatched.

## Screenshots

| Language | Desktop (1280 × 800) | Narrow (390 × 844) |
| --- | --- | --- |
| Chinese | [New diary](zh-1280-create.jpg) | [New diary](zh-390-create.jpg) |
| English | [New diary](en-1280-create.jpg) | [New diary](en-390-create.jpg) |
