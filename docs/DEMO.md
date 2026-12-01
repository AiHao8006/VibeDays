# Local demo

The demo uses the current application with a frozen sample diary. It works locally without personal-diary configuration, history access, a model or Git synchronization.

## Open and explore

Use Node.js 24+ and run from the scripts directory:

```text
node agent.mjs demo
node agent.mjs demo --no-open
```

The first command opens the current computer's system default browser. The second starts or reuses the same local service and returns its address without opening a browser. On Windows, double-click `scripts/open-demo.cmd`. You can also ask your Agent (for example Codex) to open the local VibeDays demo; this routes directly to `demo`, without onboarding or a personal source selection.

The sidebar marks the page **Demo mode**. Browse the timeline, search, inspect project history, expand original-source notes, and try diary/project editing, Todo, medals, colors, icons, save and undo. The sync control explains why the sample is frozen. A full page reload starts a fresh copy. Separate tabs and page loads have independent copies; edits are not shared between them. Reading positions, Todo drafts and height preferences remain in that page's memory.

New demo pages use English for both the interface and sample content, regardless of the browser's automatic language list or personal diary preferences. For an explicitly selected Chinese presentation, add `?lang=zh` to the returned demo URL; Chinese font support must also be available. `?lang=en`, missing language choices, unsupported choices, and unavailable Chinese fonts use English. This override applies only to the demo. Ordinary diary content keeps its original language.

Right-click the main diary background and choose **Change interface language** to try Follow system, 中文 or English. Only the interface changes; the page’s original frozen sample language stays intact. The choice is isolated to that page and resets on reload.

Page dates and status timestamps use the browser's local time zone. The demonstration's sample calendar remains frozen, including its diary "today"; a different display zone does not shift the archived sample dates or time anchors. Existing personal publications also retain their recorded day dates and boundaries. This presentation change does not migrate diary archives.

## Frozen data and provenance

Dataset `local-demo-v2` covers **2026-08-27 through 2026-10-25**, 60 calendar days, with **32 projects and 151 unique project/day notes**. Its diary “today” is always 2026-10-25; timer deadlines and session cleanup use the real clock. VibeDays, developed internally as AIdiary, contributes 15 selected development notes; 31 fictional coding projects contribute 136 notes. The larger examples include a local knowledge-base CLI, an Android focus app, a Rust sync service and graph retrieval experiments. Eighteen projects are one-day coding tasks. The calendar includes a dominant long-running project, parallel work, sparse and dense dates, pauses and resumes, empty intervals and mixed coverage.

VibeDays is the sole real-content exception: its frozen notes are selected development summaries authorized by the project owner, with private paths, device identifiers and unrelated projects removed. Original dates, facts and coverage limits are retained; English text is a translation of those selected summaries. The other 31 projects are fictional. Source identities and labels, message counts and timing, heartbeat waves, medals and Todo states are simulated for every project, including VibeDays. They do not establish authentic activity statistics, model execution or feature acceptance. The seed contains no raw conversation records or model receipts.

The v2 shape was calibrated against anonymous aggregate statistics of the owner's published diaries, with authorization. Project lifetimes, daily concurrency, message counts, session spans, time-of-day patterns and the long tail of message lengths guide an independently generated frozen schedule. Other real projects' names, text, identifiers and day-by-day trajectories are not copied. Synthetic observations drive both message-count-weighted time anchors and the existing heartbeat renderer. Short single-message sessions, clustered work and separated bursts replace the old evenly spaced activity pattern. Startup never rereads the published diary or the private statistical report.

These reviewed seeds live in the script repository and are not refreshed from a personal diary at startup. Demo edits write only to the page's project-local sandbox under `.local/demo/`; the frozen seed and adjacent personal data repository stay unchanged. Reloading or leaving the page requests session retirement. The service cleans up idle or abandoned sandboxes if the browser cannot deliver that request. If a session expires, reload the page to start a new copy.

This version provides a local experience. It does not provide hosted access, a Pages/Codespaces launch button or a deployment package, and it does not change repository visibility.

## Runtime and extension contract

The public `demo` entrypoint branches before personal configuration and onboarding. The service has its own identity, lock and loopback port, so a personal diary can run at the same time. The server marks its HTML with `aidiary-mode=demo`. At page startup, `web/runtime.js` resolves the interface language and creates a session with `POST /api/demo/session` and `{locale: "en" | "zh"}`. The response supplies `token`, `today`, `dataset_id` and `locale`; subsequent API requests carry `x-aidiary-demo-session`.

Each session materializes the seed with the existing publication validators. The server selects its sandbox configuration for the ordinary timeline, editing, color, visual scheme and extension routes. The current frontend, validation, persistence and undo implementations handle the interactions. Each demo opens in Classic and resets its scheme when reloaded. Collection, processing, update, synchronization and startup-action routes are blocked by the service; the frontend also suppresses automatic refresh and launch-intent consumption. Do not implement successful fake responses for these actions.

Browser modules receive `host.fetch`, `host.sessionStorage` and `host.localStorage` for writes, drafts and local preferences; existing `host.api` and `host.read` remain the read path. These facilities use the ordinary browser in personal mode and the page session or memory adapters in demo mode. Pass them explicitly to owned components. Do not replace `window.fetch`, `Date`, `Storage` or the browser window with a fake global object.

Features declare a lazy `demo.initialize({config, packets, catalog, today, locale, activity})` hook in their discovered descriptor. The `activity(projectId, date, sourceId)` callback supplies frozen anonymous observations and their matching count and time anchor; the heartbeat initializer uses these same observations. Keep the initializer, sample data and validation in the feature's own directory. It writes only the sandbox and uses that module's real validators; it must not invoke models or claim authentic model receipts. A browser feature without demo support fails explicitly instead of silently disappearing. Core-only installations remain supported.

## Keep the demo compatible

Every frontend, backend interface, optional feature and visual scheme change must continue to work with the local demo. Reuse the production business path, update the frozen format and feature initializers when contracts change, and preserve both language variants. Keep factual VibeDays excerpts separate from simulated statistics and never add private data during routine seed maintenance. Replacing the reviewed corpus requires intentional maintenance.

Preserve the varied activity shape when maintaining the seed: check the long tail of project lifetimes, daily project concurrency, message-count and length distributions, short sessions and separated activity bursts. Use reviewed anonymous aggregate profiles for shape checks rather than copying personal daily sequences or filling each project/day uniformly. Keep private analysis files outside version control. Verify that anchors and heartbeat observations describe the same simulated messages and that both language variants retain identical dates and activity metadata.

Run the relevant shared and feature tests and the project test entrypoint. Verify a clean installation without personal configuration, independent tabs and reload reset, service coexistence, blocked model/Git operations and expired-session recovery. For interface changes, check desktop and narrow layouts in both languages, including search, date/project navigation, expanded notes, empty-date folding, waves, medals and Todo, plus edit/save/delete/undo. Confirm that neither personal data nor browser storage changes. Recreate README screenshots from this same demo and update their provenance in [assets/SOURCES.md](assets/SOURCES.md) when the interface or corpus changes. Runtime release candidates must include the demo code and frozen seeds while excluding `.local/`, personal data and test-only fixtures.
