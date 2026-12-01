# Largest empty-region placement — 2026-11-24

The previous search treated all zero-overlap positions alike and preferred the
saved position. A silent character could therefore choose a small pocket whose
right-hand conversation later covered a diary card. The new search first picks
the largest empty rectangle that fits the entire expanded frame, then uses the
saved position to choose a point inside equally large suitable regions.

An obstacle-edge grid and histogram sweep compare rectangle area. Crowded pages
cap each axis at 256 edges and round obstacle coverage outward. When no empty
region fits the expanded frame, the existing weighted-overlap fallback protects
controls preferentially. Empty space cannot be guaranteed on a crowded narrow
page.

The host always reserves the right-hand conversation width, including while
silent. Diary scroll, content mutations and journal size changes schedule a new
search after layout. Companion-owned mutations do not trigger that search;
active dragging is preserved and observers disconnect on disposal.

## Verification

- Geometry and interaction regressions cover region area versus saved position,
  unsuitable large regions, overlapping/clipped obstacles, weighted fallback,
  narrow screens, 60 deterministic layouts compared with exhaustive rectangle
  enumeration, and more obstacle edges than the grid budget.
- Host regressions cover silent reservation, opening a reply, automatic speech,
  both languages and widths, delayed diary layout, timeline scrolling,
  companion-mutation isolation, active dragging and observer cleanup.
- Actual browser checks used the real frozen demo and real companion module in
  a separate project-local demo service. Its materialization enabled the
  companion only in its isolated sample sessions. No personal diary, model or
  synchronization was used. Desktop checks measured zero card intersections in
  the captured layouts; narrow pages verified fit and reachable editing, with
  the documented least-overlap fallback when space was insufficient.
- Screenshots: `en-desktop.jpg` and `zh-desktop.jpg` at 1440×900;
  `en-narrow.jpg` and `zh-narrow.jpg` at 390×844. Opening the reply retained the
  silent character's coordinates. Browser viewport overrides were reset.

Local checks:

| Command | Result |
| --- | --- |
| `node --test features/companion/tests/*.test.mjs` | 229 passed |
| `node scripts/test-frontend.mjs --test-concurrency=4` | 727 passed |
| `node scripts/test.mjs --test-concurrency=4` | 2384 passed, 3 skipped, 2 startup/checkpoint failures; both isolated rechecks below passed |
| `node --test features/companion/tests/placement.test.mjs features/companion/tests/companion-web.test.mjs` | 102 passed, including the final queued-frame/drag race fix |
| `node scripts/check-boundaries.mjs` | Passed |
| `git diff --check` | Passed |

The discovered project suite was also run under the Agent-hosted WindowsApps
Node. Its Windows tray restart check reported `DESKTOP_START_TIMEOUT` and
reproduced in isolation; a real subprocess cancellation check also timed out.
Running each exact isolated test with the repository's `runtime/node.exe` passed
(1/1 each). The tray test installs no companion feature. No tray or process
implementation was changed, and the two failed synthetic tray fixtures were
identified by their exact installation paths and stopped. Hosted CI was not
dispatched.
