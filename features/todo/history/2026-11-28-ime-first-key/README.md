# First-keystroke IME acceptance

Reproduction: add a row, enter its project name, move right into the task cell,
then start Chinese input. Previously, the selected textarea was natively
read-only until its keydown handler ran, so the first letter bypassed IME.

The editor now keeps textareas natively writable and tracks cell selection
separately from editing. `data-text-editing="false"` also lets the shared undo
host preserve page undo while the cell is selected. Typing/composition replaces
the selected value; F2/pointer editing retains the caret. Disabled/view-only
controls and existing write guards still control whether edits are allowed.

Validation:

- The new-row regression failed on the previous implementation because the
  content cell was read-only before the first key; it passes after the fix.
- Feature frontend and shared undo checks pass, including existing navigation,
  autocomplete, confirmation, completion, conflict and draft-recovery scenarios.
- `browser.mjs` passes 32 checks in headless Windows Edge using the real frozen
  demo: Chinese/English interfaces at 1280px and 390px widths. Chromium IME
  protocol verifies the first composing letter and the committed Chinese value,
  both in new and existing cells. It also checks Enter, horizontal/vertical
  navigation, Tab, replacement typing, caret editing, native undo and page undo.
- `browser-report.json` records the rendered checks. The four PNGs show both
  languages and widths. All data is isolated demo data.
- `node scripts/check-boundaries.mjs` passes.
- The complete discovered project suite (`node scripts/test.mjs
  --test-reporter=spec`) passes: 2,572 passed, 4 skipped, 0 failed or cancelled
  out of 2,576 tests, in 635 seconds on Windows. This includes the Todo backend,
  feature contracts, demo, shared undo, packaging and desktop lifecycle checks.

The browser evidence exercises Chromium composition, rather than a physical
Windows input-method candidate window. No personal diary, model, data sync or
hosted GitHub CI was used.

Replay from the scripts root, with a locally installed Playwright module:

```powershell
$env:AIDIARY_PLAYWRIGHT_MODULE='<absolute path to installed playwright>'
node features/todo/history/2026-11-28-ime-first-key/browser.mjs
node scripts/test-frontend.mjs --filter=features/todo/ --filter=edit-history
node scripts/test.mjs
```

Generated replay files stay in `.local/todo-ime-20261128/`. Integration tests
need permission for local loopback HTTP and Git subprocesses; the restricted
sandbox denied those operations, so final suite acceptance uses normal local
permissions.
