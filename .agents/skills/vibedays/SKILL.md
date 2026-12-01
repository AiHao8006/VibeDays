---
name: vibedays
description: Configure and operate VibeDays. Open the supervised diary, upload local agent text without an LLM, centrally integrate new records, synchronize published data, or manage settings and installed features. Bare invocation follows saved startup behavior and returns the frontend handoff/menu promptly.
---

# VibeDays

Use the stable public facade in [scripts/diary.mjs](scripts/diary.mjs), with an absolute path when working from another project. Scripts and private diary data are separate repositories; retain established AIdiaryScripts/AIdiaryData paths and use VibeDaysScripts/VibeDaysData for new installations. Read [the Agent entry guide](../../../docs/AGENT_START.md) before first setup or recovery. Maintenance follows [AGENTS.md](../../../AGENTS.md), [CONTRIBUTING.md](../../../docs/CONTRIBUTING.md) and [ARCHITECTURE.md](../../../docs/ARCHITECTURE.md).

## Installation and choice interface

For first installation follow [location and native choices](../../../docs/INSTALLATION_CHOICES.md) before cloning, downloading tools or writing state. Reuse an established installation. Otherwise show actual recommended/alternative user paths in the current Agent host’s available native choice tool, outside the unrelated chat project. User submission authorizes that location; do not ask again. A merely preselected, unsubmitted default is not an answer. Prefer the same native selector for role, Linux mode, repository, processor and optional features; keep a compact numbered fallback only when the host exposes no usable selector. Use a folder picker or built-in custom answer for custom paths and adapt to the tool schema. Never require typed JSON/IDs/paths for standard options. The optional read-only planner is not a prerequisite before the first clone.

## Current responsibilities

Keep all shared instructions and handoffs agent-neutral. The operating Agent (for example Codex), selected record platform and central backend are independent. Derive kinds/roots from the user's selection and saved bindings, never the current chat/model or an example. For new enrollment require the actual kind explicitly; never silently bind it to Codex. Keep existing identities and actual adapter/backend requirements intact.

A designated integration device runs the central integrator and frontend and can also upload its local records. Other devices can run only a model-free uploader; they need an Agent for setup/recovery, not a continuing summarization session. Initialize the shared private v2 repository on the integration device first. Honor the role in the user's README prompt through [onboarding](references/onboarding.md). The uploader handles only explicitly registered local agent endpoints and never calls an LLM. Central refresh pulls shared raw text, detects new sequences/revisions, summarizes them, merges projects, publishes diaries and synchronizes user actions. One private GitHub repository stores all shared data and performs no processing.

The operating Agent can guide enrollment of any explicitly selected local endpoint, including Claude Code upload-only from Codex or Claude Code; verify its actual native root and account without enrolling unrelated sources. On Windows/macOS ask the missing installation role: upload-only (default) or organize the diary. A new organizer separately selects its central processor and whether to upload the selected local endpoint; pass `--upload-local yes|no`, asking history only for yes, and a selected `--backend` (`none` only for explicit deferral). Guide first-time private GitHub repository creation/join and normal sign-in. One machine may mix roles under one installation/tray; reuse its existing main binding. Linux/WSL only uploads: offer finite `collector once` through this skill (default) or exact nohup instructions for the user to execute in their own terminal. Never launch Linux persistent background work on the user's behalf. Preserve the main profile/processor, register each actual raw root and reuse the one device uploader lease. Never create a model or a second installation per source, bind another platform to the main source ID, or invent endpoint `role` settings. Follow [the desktop walkthrough](../../../docs/ONBOARDING.md#windowsmacos-first-configuration) and [platform/source workflow](../../../docs/ONBOARDING.md#platform-and-local-endpoint-plan).

An uploader owns only its generated `records/<endpoint>/` directories and does not clone other devices' records. The main process owns published diaries, human sidecars, unknown-source fallback and declared feature data. Repository credentials are not per-directory ACLs; programmatic scope validation enforces the roles. Ordinary uploads and sync never force-push or resolve a divergent branch by choosing a winner.

Upload only human prompts and proven completed formal answers, not commentary, reasoning, tools, injected context, subagent dispatch, attachments or binary data. Unknown/active formal state remains deferred with precise coverage. Deterministic redaction precedes 64 KiB UTF-8 head/tail truncation; shards are at most 1 MiB, each raw-record upload round at most 8 MiB and the private checkpoint/outbox at most 128 MiB. Main publications prepare bounded date/file batches before one atomic branch switch; their total content is not capped at 8 MiB. Never upload fixtures as personal records or claim a source is complete when its final-state evidence is unavailable.

Generated device/platform/slot IDs, writers, baselines and native message keys are stable. Local machine-fingerprint verification prevents a copied installation from silently writing another device's endpoint. Slots are not reused after configuration deletion. Register through public collector configuration; do not hand-edit generated identity/head metadata. See [storage](../../../docs/DIARY_STORAGE.md).

## Bare invocation and opening

First run `node <diary> start --kind <actual-agent-kind> --plan`. Unfinished/new setup follows [onboarding](references/onboarding.md); configured use follows the saved skill behavior. Do not repeat choices or authorization already established.

On a known upload-only installation, use `collector status` for inspection. Windows/macOS starts/reuses the native tray through `open` and performs upload under its supervision; standalone watch is unsupported. Linux uses `collector once` for finite upload, or user-started `collector watch`. A startup plan requesting main onboarding does not invalidate its collector or authorize `setup create/join`, a model or a data clone. Pure collector enrollment does not install main skill discovery. Keep the requested role and inspect the collector separately.

The default refresh-open starts/reuses the native owner and configured browser, then hands the action to the existing frontend sync button. Return its handoff result and complete dynamic menu immediately. A handoff, browser request, accepted action or local publication is not synchronization completion. Do not run a second foreground refresh or poll the handed-off action. `--no-open` defers browser-owned work; a saved foreground refresh is an explicit separate behavior.

Windows/macOS opening uses VibeDays.exe/VibeDays.app with no extra terminal/window. This also starts pure upload without a main profile or diary page. Upload and integration execute only while that native owner is alive; no separate watch, hidden uploader, scheduled task or LaunchAgent. For an organizing installation the browser is the main interface. Never substitute an embedded browser or read-only viewer for an actionable opening failure. Prefer bundled Node (`runtime/node.exe` on Windows); resolve the actual verified macOS runtime through the supplied app rather than assuming a global Node installation. Repeated opening reuses the verified owner. Closing the browser leaves it running.

Tray Pause/Resume supervises upload, central integration, transfers and declared feature background work for every desktop installation. Collector endpoint logs are under `.local/records/endpoints/<endpoint-id>/logs/`; `collector status` supplies exact paths, PID and start evidence. Logs are bounded and omit raw text/secrets. Pause cancels active background work while retaining local reading/editing; Quit stops owned work within the native two-second total deadline. Restart validates completed artifacts and replans unfinished input. Linux uses the same collector once/watch functions and device lease. Automatic integration requires an explicitly configured autonomous processor; deterministic upload and published-data transfer are independent of LLM availability.

## Configuration and enrollment

If no initialized diary repository exists, explain the first Windows/macOS organizer prerequisite and ask only the user's missing choice; do not silently promote default upload-only. For Linux/WSL first setup, use [the ordinary-user runbook](../../../docs/LINUX_UPLOADER.md): sign in with the user's own GitHub account, clone the stable scripts branch from the README repository (or their explicitly selected authorized repository), then enroll the selected adapter's actual native root to upload into their same initialized private data repository. Codex and Claude Code follow their own native guides. A Linux VM/container uses this same flow with its own installation, authentication and device identity, reading records directly there; the Windows/macOS main host keeps its integration/frontend. Ordinary-user operation does not require public repositories, an installation archive or a host-side transcript mirror; no full data clone is needed. The Linux wrapper defaults to read-only collector status; stop a standalone watcher before script/runtime updates, including while its per-round lease is absent.

Use `configuration` to inspect current effective values and field ownership. `configuration --export` refreshes the private editable document; preserve notes, unknown fields and pending edits. Change only selected supported settings, then run `--check` and `--apply`. Saving JSON alone does not apply it. `settings.records` contains editable upload knobs; `reference.record_endpoints` is a generated read-only view. Endpoint registration uses `collector configure`, not manual identity changes. Verify fresh effective values and report `restart_required` accurately.

Upload-only enrollment needs the private repository and explicit source roots, no model and no full data clone. `collector configure --existing-sources` registers actual already-configured profiles without discovering unrelated sources. `--register` takes an explicit platform/root binding. Before a new endpoint is allocated, ask through the host’s native choice UI for last 7 days (`7d`), last 30 days (`30d`) or all available records (`all`), then pass `--history` with that submitted choice. Missing selection is a required decision, not permission to silently enroll from now. Persist the absolute start once and retain it on retry; later messages in existing sessions remain eligible. Existing registered endpoints keep their baseline/identity until an explicit `collector import-history --source <endpoint> --history 7d|30d|all` action widens the effective scope without resetting accepted history. Follow [initial history import](../../../docs/INITIAL_HISTORY.md). Layout migration itself does not silently re-collect chats. Missing assistant completion evidence remains deferred rather than forcing a model pass.

The central processor uses `processing` and its selected backend/model/reasoning, with no silent substitution. New organizers choose Codex Luna or Luna with their own API key, with supported alternatives/explicit deferral available; existing concrete pins and other supported backends remain intact. Codex/API Luna configuration can follow `luna-latest/high`. For API guide `processing --api-init`, local editing of its returned private file and `processing --api-test` after saving; explain the sample request can use API credits and sends no diary history. Never ask for keys in chat. A session processor requires the actual matching agent/model/speed and a genuine continuation receipt. Model credentials belong to that processor, never the uploader or shared repository. Read the backend/module guide before setup changes.

If authentication is needed, promptly identify the normal owning app/system prompt, what triggered it and why; the user enters credentials there, never in chat. Reuse existing authenticated GitHub CLI or a trusted installation-local `.local/tools/github-cli/bin/gh` when available. Do not copy credential stores or alter global authentication to work around a failure. See [operations](references/operations.md).

## Grouped action menu

Present the complete returned `menu_text` with its section headings: diary/synchronization, installed features, record sources, settings/maintenance and tray service controls. Preserve fixed routes and dynamic extension numbers. Do not flatten the sections or omit service controls:

1. Open diary: the ordinary supervised frontend in the configured browser.
2. Read diary: published summaries/history without collection or a model.
3. Push: model-free upload of registered local human prompts/formal answers.
4. Synchronize: central pull, incremental LLM summarization/project review, diary publication and final data synchronization.
5. View status: actual upload, processing, integration and transfer state.
6. Settings: browser/language/service/sync and installed-feature choices; only supplied values change.
7. Sync published data only: transfer existing published/user/feature data without new collection/model integration.

Installed feature actions follow these, then installed agent actions, then management actions for default behavior, visual scheme and script updates. Use returned numbers, not guessed constants. Menu replies follow the last displayed menu/submenu. Saving a skill behavior applies on the next bare invocation. Unknown commands fail rather than falling through to refresh.

## Command routing

`<diary>` is this skill's absolute `scripts/diary.mjs` path. Replace `ACTUAL_AGENT_KIND`/`<kind>` and root placeholders with the selected adapter's real canonical ID and verified native path before execution. Commands return JSON or a nonzero error; preserve their actual failure category and retry checkpoint.

| Intent | Public command |
| --- | --- |
| Demo before personal setup | `node <diary> demo` (`--no-open` returns its address) |
| Inspect/resume first setup | `node <diary> setup inspect --kind <kind>` / `setup resume --source <source>`; follow returned next steps |
| Preview/execute saved startup | `start --kind <kind> --plan`, then `start --kind <kind> --plan-id <id>` |
| Open supervised diary | `open`; `open --no-open` keeps browser-dependent work deferred |
| Read published diary | `read`, `read --date YYYY-MM-DD`, `read --from ... --to ...`, `read --project <returned-id>` |
| Inspect uploader | `collector status`; optionally `--source <owned-endpoint-or-source>` |
| Configure uploader | `collector configure --repository <owner/private-repo> --history <submitted-7d-or-30d-or-all> --existing-sources --set '<JSON>'` |
| Register explicit endpoint | `collector configure --history <submitted-7d-or-30d-or-all> --register '{"platform":"ACTUAL_AGENT_KIND","recordRoot":"/ABSOLUTE/NATIVE/RECORD_ROOT"}'` |
| Import earlier history on an existing endpoint | `collector import-history --source <endpoint-id> --history <submitted-7d-or-30d-or-all>`; finite upload, fixed scope, same identity/checkpoint |
| Upload once / Linux loop | `collector once` / `collector watch`; `push` is the fixed local-upload route |
| Central integration | `refresh` |
| Transfer existing data | `sync`; `sync --pull-only` downloads only |
| Check status/settings | `status`, `settings`, `processing`, `configuration` |
| Apply selected settings | `settings --set '<JSON>'`; use module-owned validators for feature options |
| Edit private configuration | `configuration --export`, then `--check`, then `--apply` |
| Choose central model | `processing --set '<JSON>'`; `processing --clear` removes it |
| API credential-file setup/test | `processing --api-init` / `processing --api-test`; never place the key in chat |
| Installed feature/module menu | `extensions`, `menu`; read the selected module's documentation |
| Manual ChatGPT acquisition | `chatgpt-sync`, then its real response import; read [routing](references/chatgpt.md) |
| Skill behavior or scheme | `skill-behavior`, `skill-behavior --choice <id>`, `visual-scheme`, `visual-scheme --set <id>` |
| All tray actions | `service` lists the submenu; `service status`, `service open`, `service open-config`, `service pause`, `service resume`, `service restart`, `service quit` execute it. `--choice <returned-number-or-action>` also works; submenu replies use its own numbers. |
| Scripts check/update | `update-scripts --check` / `update-scripts` through the clean-checkout workflow |
| Inspect/apply data repair | `migrate-records` / `migrate-records --apply` |
| Main-only storage maintenance | `maintain-records`; follow the storage reservation/proof rules |

Service control uses the verified local tray owner and private capability, without computer use. Restart/quit wait for the old native owner and worker to exit; restart also verifies the replacement is ready. An accepted request alone is not completion. A stopped owner must be started with `open`.

Explicit foreground actions wait for their own result. Full refresh requires completed action state, confirmed non-pending synchronization and usable matching integration. Upload completion is only the accepted-head result, not a claim that a diary was generated. Plain sync has no model claim. Browser-default startup returns after handoff and does not wait for those completion fields.

Read a returned project ID before filtering; identical names can be ambiguous. Diary days run from 04:00 Asia/Shanghai; browser display times remain local. Date-range reads are limited to 31 days per window; split larger windows. Full project history has no such window limit. The separate [history skill](../vibedays-history/SKILL.md) reads existing context progressively without setup or synchronization.

## Scope, retention and maintenance

Human edits, names, merges/splits, deletion tombstones, appearance and undo retain their current stamped sidecars/baselines. New model facts cannot erase user decisions. Preserve source languages, fixed identifiers and honest coverage; unknown account size, absent assistant text and unread attachments alone do not prove missing messages.

Ordinary raw cleanup retains each endpoint's newest 90 diary dates with records and requires exact main-process consumption/eligibility proof. The uploader deletes only its own eligible data; no ordinary offline-device cleanup proxy is assumed. Main-only capacity maintenance may explicitly dispose of unprocessed raw records with permanent loss ranges/day coverage. The main process alone can reserve and perform the approved latest-tree history policy with the exact remote-head lease; ordinary uploads/sync never rewrite history. Git history, raw retention and published-diary retention are distinct.

Keep private state inside the installation and original history read-only. Never edit remote pointers/identity, overwrite another device, reset unbacked work or fabricate receipts to clear a failure. A branch conflict requires an agent to preserve both sides. Read-only inspection does not rewrite installation handoffs or initialize new sources.

Maintenance preserves demo isolation, the frozen bilingual corpus and its limited real-content exception. Scripts and data delivery are separate repositories/actions. Run local checks and report their actual scope. PR checks run automatically on opened/updated PRs and add affected-platform checks when needed. Full Stable release validation remains maintainer-dispatched; follow [the contribution policy](../../../docs/CONTRIBUTING.md).

## Cross-device script version warnings

Every upload records the local scripts Git commit in its owned endpoint metadata. Main devices also report their version under `published/script-versions/<device-id>.json`, including installations with no local record endpoint. Before uploading, clients compare these peer commits by ancestry rather than report timestamps; an official repository update alone is not a peer-version warning. Older clients without a version report remain readable.

The advisory is stored device-wide in `.local/script-version/status.json` and returned as `script_version` in status and operation results. Upload/sync success remains independent of `script_version.warning`. Linux prints `[WARNING]` to stderr; Windows/macOS show tray/menu-bar attention; the organizer's synchronization-button log shows the persistent warning in either interface language. The uploader reads other endpoints' version metadata only, never their conversation bodies for this check.

When `script_version.warning` is true or `agent_action` is `ask_user_to_update`, the operating Agent must show the warning and ask whether the user wants to update this local scripts checkout. Continue an already-authorized upload; ask separately before applying an unrequested update. Use `update-scripts --check` to inspect and the existing clean fast-forward updater after the user agrees, preserving local changes and stopping the native owner or Linux watcher before applying. A successful upload, missing peer report, or unavailable network does not clear known requirements. Only verified equality or ancestry containing all retained peer commits clears them. Divergence, repository mismatch and unavailable comparison remain advisory and need Agent inspection; never reset or force-push to dismiss them.
Manifest-managed releases retain their source Git version in release-manifest.json; legacy packages without this evidence report an unknown version. If more than 512 unresolved commit requirements accumulate, an explicit overflow advisory stays active and requires Agent inspection rather than silently dropping evidence or claiming synchronization.
