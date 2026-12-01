# Stable placement and surrounding clearance — 2026-11-25

Scrolling and timeline mutations previously ran a new placement search, making
the character chase the moving diary. A largest rectangle could also put the
pair directly against a card edge, and the Todo document was represented only
by its individual editors and buttons.

The companion now searches on first enable/open and actual viewport size
changes, including maximize/restore. Resize events use a trailing 200 ms timer;
duplicate dimensions do not schedule a search. Journal scrolling/panning,
refresh, card and Todo changes, and sidebar layout changes keep the position.
The content may therefore pass behind a stationary companion while scrolling.
The complete right-hand conversation remains reserved while silent.

Placement first attempts 64 CSS pixels of surrounding content clearance,
reducing that gap only when the expanded frame cannot fit. It then centers the
pair in the largest suitable region. This favors an isolated neighborhood over
a larger but thin gap between content. Labelled native content sections and
separators are generic obstacles, protecting the whole visible Todo board and
divider without importing or naming its implementation in the companion.
Crowded pages retain the weighted least-overlap fallback.

The small shared `host.initialConfiguration` promise allows geometry sampling
after all initially enabled modules have configured and the host has reflowed
on the next frame. It is one-time, does not block `configure`, and adds no
feature-specific host branch. DOM-free hosts can omit it.

## Targeted and browser verification

- `runtime/node.exe --test features/companion/tests/placement.test.mjs features/companion/tests/companion-web.test.mjs tests/extensions-web.test.mjs`: **117 passed**.
- Regressions cover resize coalescing, duplicate dimensions, cancellation on
  disposal, initial section readiness, wheel/pan/refresh/mutation stability,
  reserved conversation geometry, centering and clearance, sparse versus thin
  regions, clipped labelled sections, crowded-page fallback and the shared
  one-time readiness contract. The geometric exhaustive oracle explicitly uses
  zero clearance to check the underlying largest-rectangle calculation.
- `runtime/node.exe scripts/check-boundaries.mjs` and `git diff --check`: passed.
- Actual browser checks used the real frozen bilingual demo with companion and
  Todo enabled in an isolated project-local demo service. No personal diary,
  model or synchronization was used.
- Actual wheel scrolling changed timeline `scrollTop` from 3962.286 to
  3242.286; a subsequent drag changed it to 3102.857. The companion stayed at
  `left: 348px; top: 497px` throughout. Keyboard scrolling also preserved its
  position. See `browser-checks.json` for the captured measurements.
- Keyboard adjustment changed Todo height from 132 to 148 pixels without
  moving the companion (`left: 24px; top: 589.455px`).
- Screenshots use 1360×900 desktop and 390×844 narrow viewports in both
  languages. The complete expanded frame fits the narrow viewport. Captured
  sparse-project layouts leave roughly 190–210 pixels between Todo and the
  expanded frame; this is sample geometry, not a guarantee on crowded pages.
  Opening the conversation preserved the reserved pet anchor. Viewport
  overrides were reset after testing.

`runtime/node.exe scripts/test.mjs --test-concurrency=4`: **2394 passed,
3 platform skips, 0 failed** (2397 discovered tests). This run includes all
discovered modules and frontend checks, including the native tray and process
cancellation checks that had failed under the Agent-hosted runtime in the
previous change. Hosted CI is manual-only and was not dispatched.
