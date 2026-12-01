# Companion placement and community character selection

Verified on November 23, 2026. These checks cover this source change and the
recorded artwork, using isolated synthetic/demo data. They do not establish
deployment into an already-running personal diary service or real model output.

## User-visible behavior

- Opening/reloading the page, refreshing the companion and resizing the journal
  search for the least covered visible content area. The search includes the
  complete pet/conversation glass and normally keeps a 24px journal-edge margin.
- Dragging remains available. Ordinary polling, editing and conversation updates
  retain the dragged position; a subsequent refresh/resize searches again.
- Both enabled companion and journal-background context menus offer the localized
  character chooser. Apply saves the shared stamped `companionCharacter`
  preference. Close/Escape retain the existing choice and restore focus. Read-only
  viewing, load/save errors, retry and in-flight disposal are covered.
- GPT remains the default. DeepSeek is the Chinese-community blue-haired maid
  whale girl, and Claude retains the orange straight hair, sunburst/black-ribbon
  ornament, cream/black/orange long dress and book. Actual full-body/chibi
  references were inspected; sources and art terms are in
  [the character credits](../../characters/CREDITS.md). The reference rasters are
  private generation inputs and are excluded from the repository.
- Each character has four expressions and five randomly selected gestures.
  Gestures stop during interaction/backgrounding and honor live reduced-motion
  preferences. The old GPT sprite URL aliases its new canonical file.

## Local checks

| Check | Result |
| --- | --- |
| `node scripts/test.mjs --test-concurrency=4` | 2,276 passed, 0 failed, 2 platform-specific skips (Linux missing-runtime instruction; POSIX executable-mode restoration). |
| Final `node --test --test-concurrency=4 features/companion/tests/*.test.mjs tests/feature-contract.test.mjs tests/feature-compat.test.mjs tests/release-prepare.test.mjs` | 239 passed, 0 failed, 0 skipped; includes the final controller/asset refinements. |
| `node scripts/check-boundaries.mjs` | Passed; shared host change is the generic asynchronous `assets(config)` metadata hook, retaining static-array compatibility. |
| Strict installed character discovery | Exactly `gpt`, `claude`, `deepseek`; valid square RGBA expression sheets. |
| Final rendered Edge acceptance with corrected community artwork | 4 scenarios passed; 16 refreshed screenshots; 0 browser errors and 0 forbidden requests. |
| `git diff --check` | Passed. |

Totals are independent overlapping runs, not additive. The full suite was
followed by the final module/contract/release recheck after UI refinements and
the corrected community artwork. Hosted GitHub CI was not dispatched.

## Rendered acceptance

Run `node features/companion/tests/browser-visuals.mjs` with an installed
Playwright (`AIDIARY_PLAYWRIGHT_MODULE`) and Edge. The script uses the actual
application, production feature module/API/persistence and frozen demo corpus;
a test-only module wrapper exposes the mounted controller for lifecycle checks.
The deterministic clock and random seed make scheduled animations observable.

The report and screenshots are in [visual-redesign/](visual-redesign/).
`browser-checks.json` records Edge version, PNG hashes, individual scenarios,
browser errors and forbidden requests. The four scenarios are English/Chinese
at 1280×800 and 390×844. They exercise all three character saves and same-session
HTTP readback, both context-menu entry points, modal Tab/Escape and focus
restoration, actual CSS gestures and dynamic reduced motion, bounds/overflow,
pointer dragging without opening chat, drag preservation on polling, synthetic
blockers on refresh/resize and reload placement. Demo reload deliberately creates
a new isolated session and resets its preferences. All external/model/sync
requests are blocked and recorded as acceptance failures.

New character directories require a service restart to refresh its allowlisted
resource table. The new character API also requires restarting an older service;
refreshing only its browser tab cannot add a new server route.
