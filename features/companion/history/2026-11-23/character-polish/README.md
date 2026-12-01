# Character centering and display-name refinement

Verified November 23, 2026, following the initial companion character release.
The screenshots use the frozen bilingual demo, with no personal diary material.

## Findings and corrections

The Blue flying fish's idle and concerned cells had alpha-weighted horizontal
centers roughly 29–33 source pixels to the right of their square cells' center,
appearing about 5–6 CSS pixels off-center in the old 112px viewport. The other
two expressions were much closer to center, producing a visible side jump.
All three sheets were also mapped from square cells into 112×128 rectangles,
stretching the artwork vertically.

The chooser and pet now share `web/sprite.js`. It renders square source cells
through an SVG viewport with equal horizontal/vertical scaling. Per-frame
calibration centers the alpha-weighted visible artwork and aligns feet to the
same baseline. Each character uses one scale across all four expressions.
Hair, hands and tails retain a small internal margin. The three PNG hashes
are identical to the initial release, as recorded in `browser-checks.json`.

Names now read **龙族少女**, **高冷大小姐**, **蓝色大飞鱼**, and **Dragon girl**,
**Aloof noble lady**, **Blue flying fish** in English. Stable IDs and saved
preferences retain their original values; the source/design credits remain
available in the character directories.

The detail review also corrected two state issues:

- A saved but locally unavailable character now highlights the displayed
  fallback in the chooser while preserving the saved preference.
- A disabled or empty catalogue response stays retryable, so re-enabling the
  companion can recover its character and options instead of keeping an empty
  success response forever.

## Maintenance and automated checks

Each manifest can include `framing.frames` with four `{bounds, centerX}` records.
Bounds are exclusive right/bottom coordinates measured from alpha ≥16;
horizontal centers use all alpha values and pixel-center coordinates. The
server validates these against the PNG's inferred cell size. Existing name-only
manifests still work.

Run `node features/companion/tests/measure-framing.mjs --check` to verify current
calibration; `--write` regenerates only framing metadata after reviewing new
artwork. The Node-only authoring helper validates PNG checksums and decodes the
five standard scanline filters. Its regression checks compare actual image
pixels with the saved calibration and ensure image bytes/names are preserved.

| Local check | Result |
| --- | --- |
| Final companion, shared feature contract/compatibility and release-prepare recheck | 251 passed, 0 failed, 0 skipped. |
| Sprite pixel/calibration checks | 6 passed, covering all twelve actual expression cells and SVG proportions. |
| Final UI plus calibration subset | 87 passed, including fallback selection and disabled/empty-catalogue recovery. |
| Full project entrypoint, concurrency 4 | 2,287 passed, 1 failed, 2 platform skips; the failure was the existing subprocess-start readiness fixture described below. |
| Isolated `tests/interruption-recovery.test.mjs` recheck | 3 passed, 0 failed, including the previously failing subprocess-cancellation test. |
| Boundary checker and `git diff --check` | Passed. |

These totals are independent overlapping runs, not additive. Hosted GitHub CI
was not dispatched.

The full-suite failure was `Fixture did not reach its checkpoint` in the
existing subprocess test's readiness wait, before its cancellation assertion
ran. Its outstanding subprocess later reached `SYNC_TIMEOUT`, which generated
the reported post-test rejection. The same unchanged test file passed when
run in isolation, including the cancellation deadline assertion. This points
to startup timing sensitivity during the concurrent run; it does not establish
a clean full-suite pass. No subprocess/runtime implementation or timing-test
threshold was changed in this companion refinement.

## Real browser acceptance

`tests/browser-visuals.mjs` passed all eight scenarios on real headless Edge
158.0.4370.33, with zero browser errors and zero forbidden external/model/sync
requests. The final source, including catalogue retry behavior, was rerun.

The matrix covers English/Chinese at 1280×800 and 390×844, Chinese 320×480 with
DPR 2, English 1024×320, Chinese 1280×800 with DPR 2, and a 1024×640/DPR 1.25
layout equivalent to 125% scaling. The last scenario verifies CSS viewport and
pixel-density behavior; it does not claim operating-system zoom testing.

Checks include all three saved choices and same-session HTTP readback, exact
display names without model prefixes, keyboard focus/Tab/Escape, scrolling in
short dialogs, drag behavior, refresh/resize/reload obstacle avoidance and
dynamic reduced motion. Independent PNG decoding plus actual SVG screen
transforms verifies 96 pet expressions and 24 chooser previews for horizontal
optical center, a common baseline, equal-axis scaling and no visible clipping.
The renderer's geometry projection and manual screenshot inspection are
separate checks; the projection is not a claim about subpixel visual perception.

The [browser report](browser-checks.json) records each case, geometry and PNG
hashes. There are 24 current screenshots; the initial release's separate
`visual-redesign/` evidence remains historical.

![Chinese desktop chooser](zh-1280-chooser.png)

![Chinese short narrow chooser at DPR 2](zh-320-short-dpr2-chooser.png)

Restart an older running diary service to load the new sprite module and
manifest reader before refreshing its browser page.
