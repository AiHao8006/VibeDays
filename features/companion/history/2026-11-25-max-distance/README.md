# Distance from actual content and boundaries — 2026-11-25

The owner's two screenshots clarified that a character may cross the Todo
separator when the surrounding area contains no real text or controls. Treating
the whole Todo section and divider as occupied forced placement into a thin
strip above it. Stopping clearance optimization at 64 pixels and maximizing
empty-rectangle area did not implement the desired isolation criterion.

The search now maximizes the visible frame's nearest Euclidean distance to
actual content and all four journal boundaries. It has no fixed clearance cap.
Nearby-content density breaks near-equal ties, followed by the saved point.
A silent character reserves an overlap-free conversation footprint while
scoring only its visible body; invisible chat width no longer moves its visual
center. Opening a reply retains the same anchor.

Transparent borderless editors are measured locally with their actual font and
text width. Empty flex-row width, labelled section wrappers and separators are
available space. Visible borders and focused editors retain their complete
interaction footprint. Inline text uses DOM Range line rectangles. Values are
not returned, stored or transmitted. Hidden/clipped content remains excluded.
When no expanded frame fits without content overlap, weighted coverage remains
the fallback. The existing initial/viewport-size-only triggers and 200 ms resize
debounce are unchanged.

## Verification

- `runtime/node.exe --test features/companion/tests/placement.test.mjs features/companion/tests/companion-web.test.mjs`: **109 passed**.
- The geometric oracle independently enumerates dense candidate grids across
  60 deterministic layouts and compares nearest-content/border distance.
  Regressions also cover isolation beyond 64 pixels, transparent versus
  visibly edited fields, blank Todo space, conversation reservation, bounded
  crowded layouts, scroll stability and resize behavior.
- The screenshot-inspired fixture contains only anonymized rectangles and
  fictional text. Its old illustrated anchor scores 8 CSS pixels of minimum
  clearance, the desired illustrated pocket scores 74, and the new result
  scores approximately 93.17. These are synthetic geometry measurements, not
  measurements of a live personal diary.
- Actual browser rendering of that fixture used the real companion module and
  styles at 1772×832. The visible frame landed at approximately
  `(1060, 574.82)` in journal coordinates. Opening the conversation kept
  `left: 1078px; top: 592.825px`, with zero diary-card intersections and the
  complete expanded frame inside the journal. Chinese Todo text was also
  checked at 1768×832. Screenshots and the opening measurements are co-located.
  Temporary browser viewport overrides were reset.
- No source screenshot, private project name, diary text, model call or personal
  synchronization was used in committed fixtures or browser evidence.
- `runtime/node.exe scripts/check-boundaries.mjs` and `git diff --check`: passed.

`runtime/node.exe scripts/test.mjs --test-concurrency=4`: **2396 passed,
3 platform skips, 0 failed** (2399 discovered tests). Hosted CI is manual-only
and was not dispatched.
