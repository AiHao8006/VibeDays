# Cross-device script version warning acceptance

When one device upgrades its scripts while another keeps uploading, the older device now receives a persistent advisory. Upload completion remains successful. Exact commit ancestry determines whether a device contains its peers' versions; report timestamps do not determine the newest version. An upstream-only update does not create this peer warning.

Uploaders report their version in their own endpoint metadata. Organizer-only devices report under their own `published/script-versions/<device-id>.json`. Local requirements live device-wide in `.local/script-version/status.json`. Missing peers, unavailable comparison and successful transfers cannot erase unresolved commits. Equality or verified containment clears the requirement. Divergence remains advisory. The bounded overflow state explicitly prevents false clearance.

The Linux CLI writes `[WARNING]` on stderr while retaining structured JSON. Agent interactions expose the persisted status and an explicit question about updating the checkout. Windows uses an icon badge, a first-transition notification and persistent tray status; macOS uses its existing menu status and icon tooltip. The frontend uses its existing synchronization button and diagnostic log in either interface language.

## Browser acceptance

These screenshots use the frozen public demo corpus with synthetic version-warning telemetry, without personal records, collection, model execution or Git writes. The synchronization action stays available. The log wraps inside its panel at both widths; cleared live status takes precedence over stale operation warnings.

| Interface | Desktop | Narrow |
| --- | --- | --- |
| English | [1440px](en-1440.png) | [390px](en-390.png) |
| Chinese | [1440px](zh-1440.png) | [390px](zh-390.png) |

## Validation scope

Focused checks cover ancestry using real temporary Git commits, retained requirements across failed checks, multiple divergent histories, idle metadata-only reporting, organizer-only reporting, peer report ownership, malformed peer documents, package manifest evidence, offline failures, and state-write failure while uploads remain successful.

Windows surface checks passed 53/53, including native lifecycle and exact icon-pixel restoration after clearing its badge. The independent auditor started without conversation history, reported PASS, and separately verified a completed upload still carries the warning when writing local state fails. Native macOS execution was not performed; its shared controller and existing menu/tooltip route were reviewed.

The pre-existing [Mac native rebuild deferral](../../MAC_RECORDS_V2_HANDOFF.md) still applies: the checked-in App predates its current source and fails the startup freshness guard. This change preserves that guard and does not certify the old App or refresh its hashes. A real Mac build remains required before native Mac use.

An existing SSH-accessible Linux installation was inspected read-only. Its Node 24.22.3 and Git 2.34.1 ran 99/99 focused checks in an isolated source snapshot. The final proof-aware snapshot then passed 90/90 core, surface, collector, main-sync and CLI checks. The original checkout stayed clean and no watcher was left running. No production transcript upload was used as a fixture.

The isolated no-Git scenario exercised the API fallback and returned `SCRIPT_VERSION_BEHIND`. The response is filtered to status JSON before the bounded parser, so file patches cannot exhaust its output limit. External-account observations are separate from these fixture checks and do not establish readiness for another installation.

Linux validation also exposed an existing shutdown race when SIGTERM arrived during the settings reload immediately before an interval wait. Reusing the shared cancellable delay closes that gap; both the real CLI and a deterministic regression test pass.

The Windows project entrypoint completed a bounded-concurrency regression run of 2,546 cases: 2,540 passed and three were skipped. Three failure entries represented two uploader-isolation checks that observed the earlier eager Git-helper import. That import was made lazy, and both complete isolation files passed 9/9 in an independent rerun. The final warning propagation tests also cover disk-write failures overriding stale saved status in the browser, tray, terminal and Agent update question.

A Windows changed-path regression passed 172/172 checks, with no failures, cancellations or skips: script version and surfaces, collector and main sync, script updater, desktop controller/icons, Agent commands, both isolation suites and release preparation. Module boundary validation also passed. The Windows repository bundle matched its manifest; the old Mac bundle retains the documented rebuild limitation above.

Failed state writes retain their observed requirements in the running owner's recovery state until a successful write persists them. A missing peer cannot erase those requirements on the next round. A surfaced write-failure warning can only be superseded by a successful newer check that proves every required commit through equality or verified ancestry (`contained_revisions`); a newer timestamp alone is insufficient. Independent audit retested these paths and passed 28/28 core and surface checks on the final proof-aware implementation.

After that final audit correction, Windows repeated the affected core/surface, collector, main-sync, Agent and isolation suites: 110/110 passed with zero failures, cancellations or skips. These counts overlap the earlier regression run and are not additive.
