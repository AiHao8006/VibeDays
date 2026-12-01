# Diary reading and GitHub reference recovery

The reported reading warning combined diary-publication version mismatches with independent integration progress. The action's inspected safe diagnostics contained repeated `DIARY_VERSION_CHANGED` read failures, continuing after the action stopped. A synthetic backend reproduction confirmed that preserving the last accepted integration while a new endpoint awaited integration made content readers and status compute revisions from different source sets. The regression failed before the fix. All readers now compute revision metadata from the same live publication set, while displayed content still comes only from the accepted snapshot.

The action's terminal failure was a GitHub reference `PATCH` with `failure_kind: connection`, no HTTP status and one request attempt. Commit creation had already completed, so this failure was not an author/committer validation rejection.

Publication transitions now show **Reading diary** and automatically finish the original navigation or edge request after status catches up. Existing content and the reading anchor remain available. Actual reading failures explain their HTTP, connection, timeout or invalid-response reason. Manual retries show reading progress. A real synchronization failure remains a failure while publication reading is pending, and GitHub connection/timeout failures have localized explanations.

A temporary reference-update failure is verified against the remote head before recovery: accept the exact candidate if it is the head; retry that same candidate only while the original base remains current; stop on conflict, unverified reads, permanent errors, cancellation or a lost integration reservation. At most three reference updates are attempted. Trees and commits are created once per transaction, `force` remains false, and automatic author/committer identity remains `VibeDays Sync <sync@vibedays.local>`.

## Targeted tests

`node --test --test-concurrency=4 tests/web-app.test.mjs tests/frontend-startup.test.mjs tests/records-github-retry.test.mjs tests/automated-git-identity.test.mjs tests/central-record-integration.test.mjs tests/integrated-timeline.test.mjs tests/timeline-reviewed-fallback.test.mjs tests/data-actions.test.mjs`: **266 passed**. Coverage includes cached status lag, pending metadata verification, automatic navigation recovery, reading position, real failures during publication recovery, retry progress, lost reference responses, unchanged/concurrently changed heads, exhausted retries, failed verification, reservation loss, cancellation and automatic commit attribution. The backend regression verifies matching status, timeline, day-detail and project-history revisions when an additional endpoint cannot yet be integrated, preserving the accepted diary facts.

## Current installation read check

A separate read-only call using the updated backend and current published installation returned `integration_state: stale`, `source_epoch_matches: true` and `data_revision_matches: true`. Only those metadata results were recorded. No model call, collection or upload was requested, and this does not restart the existing service or recover its earlier action.

## Complete project check

`node scripts/test.mjs --test-concurrency=4` on Windows: **2,489 passed, 3 skipped, 0 failed**. This includes discovered adapters, backends, optional features, browser-free interaction checks, local repository synchronization and native tray lifecycle checks. Sandbox process/network restrictions prevented an earlier run from completing; the final run used normal local process permissions with isolated test state. Hosted CI was not requested or run.

## Browser checks

Real headless Edge ran the actual HTML, frontend modules and styles against isolated synthetic API responses. Chinese and English at 1280px and 390px passed automatic version recovery, HTTP 503 handling, visible manual-retry progress, localized GitHub failure, anchor preservation and panel viewport bounds. No page errors or unexpected network/model/write requests occurred. [Machine-readable results](browser-results.json).

| State | Chinese desktop | Chinese narrow | English desktop | English narrow |
| --- | --- | --- | --- | --- |
| Reading latest version | [Screenshot](zh-1280-reading.jpg) | [Screenshot](zh-390-reading.jpg) | [Screenshot](en-1280-reading.jpg) | [Screenshot](en-390-reading.jpg) |
| GitHub connection failure | [Screenshot](zh-1280-github-failed.jpg) | [Screenshot](zh-390-github-failed.jpg) | [Screenshot](en-1280-github-failed.jpg) | [Screenshot](en-390-github-failed.jpg) |

## Scope

Fault injection and browser checks use synthetic records, not personal diary content. They do not establish a successful real diary integration/upload or recovery of the earlier failed action. No hosted GitHub workflow was dispatched. The running service must restart to load the updated backend; the existing failed action then requires an ordinary sync retry.
