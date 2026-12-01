# Canvas acceptance: 2026-11-19

This record describes the first Canvas revision and the generalized `scripts/capture-visual-schemes.mjs`. It does not verify later changes.

## Environment

Debian Linux, Node.js 24.22.3 and headless Chromium 156. Browser acceptance used `playwright-core` 1.65.1 and Sharp 0.35.5 from a development-only directory outside the repository, selected through `AIDIARY_PLAYWRIGHT_MODULE`, `AIDIARY_SHARP_MODULE` and `AIDIARY_BROWSER_CHANNEL=chrome`. The workspace sits on a slow mounted filesystem where per-page demo sandbox creation exceeded the page's 15-second request deadline, so the browser runs served the unchanged application from a local-disk copy of this checkout. Browser-free checks ran in the checkout itself. No personal history, model, Git synchronization or hosted CI was used.

## Browser-free checks

- `node scripts/test-frontend.mjs --filter=visual-schemes/canvas/`: 4 tests passed. They load the real application in English and Chinese at 1280 and 390 CSS pixels, activate Canvas through the staged stylesheet, and require the same DOM, text and ARIA output as Classic. They drive the chooser to Canvas and back to Classic in both languages and check the stylesheet's scope, properties, tokens, manifest and preview size.
- The stylesheet checks rejected each deliberate mutation: a `padding` declaration, an unscoped selector, a geometry token (`--sidebar-control-top`), a `font-weight` change and an `@font-face` rule.
- `node scripts/check-boundaries.mjs` passed.
- `node scripts/test-frontend.mjs --test-concurrency=4` reported 653 passes and no failures before the change, and 657 passes and no failures with it.
- `node scripts/test.mjs --test-concurrency=4` reported 1,987 tests: 1,918 passed, 49 failed, 2 were cancelled and 18 were skipped. No failure was in a frontend or visual-scheme test. The same 28 failing files were run from an unmodified `git archive` of the previous commit on the same filesystem, and every failing or cancelled test reproduced there. Twenty-four cannot create symbolic links on this mount and 14 are Git-clone fixtures for script updates; the others fail on the unmodified commit as well. One timeline cache check is intermittent on both trees: the mount's coarse timestamps let a rewrite of the same size reuse a cached read.

## Browser acceptance

`node scripts/capture-visual-schemes.mjs --write-previews` passed `en-1280`, `en-390`, `zh-1280` and `zh-390`. In each, switching from Classic to Sticky notes and to Canvas preserved the measured positions, dimensions, text and font metrics of diaries, toggles, briefs, details, endpoints, tracks, dates, Todo rows and sidebar buttons. The existing checks for the missing-stylesheet failure, stale preference polling, independent pages, reload reset, Todo and project history also passed. Only the Canvas preview was kept from that run; the Classic and Sticky notes previews were not replaced.

A separate review captured English desktop screens of the timeline, expanded diary, context menu, diary editor, chooser, colors and icons, palette, Todo, project history, focused search and sync details. Chinese narrow-width screens covered the timeline, open project drawer, context menu and Todo. Chromium emulation of forced colors and reduced transparency confirmed the opaque fallbacks and the system-colored title. Computed WCAG contrast for text tokens is at least 4.5:1 on their surfaces.

## Not established

Edge, Safari and Firefox rendering, Windows high-contrast themes, macOS and Windows font rendering, and the appearance of Georgia were not checked. Hosted CI was not run.
