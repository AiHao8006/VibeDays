# Frontend tests without a browser

Use this framework when working over SSH, on a Linux server, or in an Agent session without browser or computer-use tools. It runs the real frontend application and feature modules in Node.js with an in-process DOM, synthetic API responses, controlled time and storage. It does not install or start Chromium, Playwright, Selenium, a display server, or a native desktop launcher.

Use a **development checkout** and Node.js 24+. No npm packages are required. Runtime distributions intentionally omit tests and development scripts; obtain the script repository to use these commands.

```sh
node scripts/test-frontend.mjs
node scripts/test-frontend.mjs --list
node scripts/test-frontend.mjs --filter=frontend-framework --test-reporter=spec
node scripts/test-frontend.mjs --filter=features/todo/ --test-concurrency=2
node scripts/test-frontend.mjs --test-name-pattern=retry
```

`npm run test:frontend` is an optional shortcut. With npm, put extra arguments after `--`. On Windows the bundled `runtime/node.exe` can replace `node`. Paths in filters use forward slashes on every platform. Filters select test files by substring and multiple filters are combined with OR; `--test-name-pattern` selects individual test names. Options with values use `=value`. Unknown options, zero matching files, and failing tests return a nonzero exit status.

The frontend runner shares test discovery with the complete project runner, recursively discovering shared checks and co-located module tests. It selects checks that reference frontend JavaScript or shared interface translations, directly or through test helpers. It does not traverse backend implementation graphs or import extension descriptors while discovering tests. Put new module tests in their owning `tests/` directory and import the actual frontend module or a helper that does; no central feature list is needed. `--list` shows the exact scope. The complete `node scripts/test.mjs` suite includes these checks too, alongside backend and platform checks.

## Write an interaction test

The reusable fixture driver in `tests/helpers/frontend.mjs` builds on the existing application harness in `tests/helpers/web-app.mjs`. Strict fixtures load the actual [HTML shell](../web/index.html), preserve its tags, attributes and parent structure, and fail for missing or duplicate roots. This catches markup/application drift that a fabricated element for every requested ID would hide.

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFrontendFixture } from './helpers/frontend.mjs';

test('search uses loaded data without another read', async t => {
  const page = await createFrontendFixture();
  t.after(() => page.close());
  const search = page.screen.getByRole('searchbox');
  const reads = page.calls.length;
  await page.user.type(search, 'b');
  assert.equal(page.calls.length, reads);
  assert.ok(page.screen.queryAll('.bubble').length);
  page.api.assertNoWrites();
});
```

Examples in this guide assume a test under `tests/`; adjust relative imports for a module's own tests. The fixture uses English by default. Set `uiLanguage`, `systemLanguages` and `chineseFontAvailable` explicitly when testing language selection. The simulated `FontFace` load runs the application's actual local-font probe without using host fonts. Set `windowWidth`, `viewportWidth` and `viewportHeight` to drive the application's desktop/narrow layout branches.

Time fixtures default to `initialTime: '2026-10-11T12:00:00Z'` and `browserTimeZone: 'UTC'`, independently of the executing machine. Override both for local-date, rollover, or daylight-saving scenarios. These seams affect the simulated viewer, not the process timezone or the published archive's dates. Demo Today remains the frozen sample date.

Available controls:

| Need | API |
| --- | --- |
| Find an element | `screen.getById(id)`, `getByRole(role, { name })`, `getByText(text)`, `queryAll(selector)` |
| Act like a user | `user.click(node)`, `type(node, value)`, `key(key)`, `hover(node)`, `contextMenu(node)` |
| Inspect logical output | `snapshot(node)` returns a JSON-safe DOM tree; use `assert.deepEqual` or save it to a project-local artifact |
| Check API effects | `api.calls(route, method)`, `assertCount(route, count, method)`, `assertNoWrites({ except })` |
| Inject a failed/slow read | `readStatus`, `statusResponse`, `preferencesResponse`, `responseTransform`; see existing startup tests for delayed reads |
| Drive time and publication | `initialTime`, `browserTimeZone`, `advance(ms)`, `tickIntervals()`, `flushFrames()`, `flushRequestTimeouts()`, `publication`, `status` |
| Test the demo | `createFrontendFixture({ demo: true })`; assert page-session headers and blocked model/Git actions |
| Test an optional module | Pass its descriptor, preferences and feature-owned `extensionResponse`, or use its co-located helper |

Queries return exactly one element or fail clearly. Role/name queries exclude hidden/inert/aria-hidden ancestors by default; pass `{ hidden: true }` to inspect hidden controls. Click/type reject hidden or disabled elements. Actions dispatch the relevant registered handler and drain render turns; they do not simulate native event bubbling, trusted input, focus defaults, pointer hit testing or browser text editing. Set values and invoke the relevant input/change handler explicitly for controls outside these helpers. Do not flush all timers to simulate elapsed time: timers include request deadlines; advance the clock and invoke the needed poll/timeout seam instead.

Use fixture responses only. The helper's transport does not contact a real diary, model or remote repository, and unrecognized routes fail. Some discovered integration checks start a loopback HTTP service with temporary synthetic storage; they still need no browser. Temporary process files remain under ignored `.local/`. Never replace synthetic fixtures with personal history to make a frontend check pass.

## Evidence and limits

The suite verifies application startup, DOM output, language/font fallback, search/navigation, sync dispatch and errors, reading restoration, editing/undo, feature hosting and demo isolation. The strict-shell scenario suite covers both interface languages and desktop/narrow branches; feature-owned suites cover their own contracts.

This is a behavioral framework with a small deterministic DOM adapter, not a rendering engine or a complete accessibility implementation. The shell loader supports the checked-in static markup and rejects malformed/duplicate structures; it is not a general HTML parser. The application harness evaluates the actual application body with its real imported modules supplied by the helper; it does not verify browser module loading. DOM snapshots and injected geometry do not establish CSS appearance, font glyph rendering, physical layout, native event propagation, browser compatibility, or screenshots. Keep actual browser/visual acceptance separate when that evidence is needed, and state the verified scope honestly. A browser-free Agent can complete behavioral checks and leave visual acceptance explicitly unverified.
