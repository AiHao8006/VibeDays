# Agent tray controls, grouped skill menu and interface language

Verified locally on Windows x64 on 2026-11-23. The maintenance scenario is applying code/configuration changes without asking the user to click the tray restart menu. Every existing tray action now has an agent command; service restart/quit distinguish request acceptance from verified completion. The skill menu retains existing numbers and groups diary/synchronization, installed features, record sources, settings/maintenance and tray controls.

The main diary background menu now offers Change interface language / 界面语言切换. Follow system, 中文 and English save only the interface preference, apply immediately and preserve diary content and the reading anchor. Failed writes keep the draft for retry; older preference polls cannot revert the saved choice. Demo changes remain page-local and reset on reload.

## Verification

- `node scripts/test.mjs --test-concurrency=4`: 2,250 tests executed; 2,245 passed, two platform checks skipped and three old menu-inventory expectations failed. Those three assertions were updated to include the new service action. Both complete affected contract files then passed (eight tests), and the affected core-only release test passed separately. There were no other failures in that full run.
- Final `node scripts/test-frontend.mjs --test-concurrency=4`: all 680 tests passed, including language switching, failure/retry/cancel, stale preference polls, read-only pages and missing Chinese fonts.
- Final desktop control/controller run: all 21 tests passed. A real Windows EXE and real HTTP worker in a separate synthetic installation were paused/resumed, restarted and quit through the agent interface. Restart verified changed native/worker PIDs, a changed owner instance, the old processes exiting and the replacement homepage responding. This used no browser clicks; model, editor/browser dispatch and repository inputs were synthetic.
- Real headless Edge: English and Chinese at 1280 × 844 and 390 × 844; keyboard context menu, language dialog bounds, switching both ways, Follow system, unchanged diary text and no page errors. Screenshots below use the frozen demo only.
- Windows native binary rebuilt; repository bundle verification and module boundaries passed. Final Windows package smoke passed with bundled Node 24.22.2, zero visible windows, released leases/locks/port and unchanged synthetic data. No model call or upload occurred in the package smoke.
- The original installation was restored with browser opening deferred; the new `service status` command verified its native owner and running worker.

The macOS source implements the equivalent native restart/quit dispatch and restart menu, but was not built or executed on this Windows host. Its previously deferred native build remains required. Hosted GitHub CI was not requested or run.

## Screenshots

English desktop menu:

![English desktop context menu](en-desktop-menu.png)

Chinese desktop dialog:

![Chinese desktop language dialog](zh-desktop-dialog.png)

English narrow dialog:

![English narrow language dialog](en-narrow-dialog.png)

Chinese narrow dialog:

![Chinese narrow language dialog](zh-narrow-dialog.png)
