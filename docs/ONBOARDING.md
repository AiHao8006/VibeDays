# Agent workflow: integration devices and upload-only devices

This is the executable workflow for Agents receiving the setup request in the bilingual README. Keep user-facing setup concise there; maintain commands, prerequisites, verification and recovery here. Read [AGENT_START.md](AGENT_START.md) for runtime selection and read-only inspection. This guide owns setup; main-device daily use belongs to the [skill](../.agents/skills/vibedays/SKILL.md). Keep resumable requirements in the ignored installation handoff described by [PRIVATE_CONFIGURATION.md](PRIVATE_CONFIGURATION.md), without treating prose as runtime configuration.

VibeDays combines one person's conversations across devices in one private GitHub data repository. Devices upload new, sanitized user prompts and completed formal assistant answers without an LLM. A configured frontend integrates received records into readable diaries using its selected processor. The working-code repositories described by those conversations are diary subjects, not diary-storage targets.

Before any first-install writes, follow [installation location and native choices](INSTALLATION_CHOICES.md). Reuse a verified existing installation; otherwise show a native choice dialog with actual standard user paths and install only after the user submits a selection. Submission authorizes the selected path without another confirmation. Never default to the unrelated code project hosting this chat, a relative clone path or a temporary directory. Apply the same native-choice preference to every missing role/repository/model/feature question; use the documented numbered fallback only if the host has no usable selector.

Keep the complete scripts installation in the selected permanent writable container. New installations normally use adjacent `VibeDaysScripts/` and `VibeDaysData/`; existing `AIdiaryScripts/` and `AIdiaryData/` names remain supported. Do not create a third repository in their parent. If both data-directory names exist, select the intended checkout with `setup inspect/create/join --data-directory AIdiaryData|VibeDaysData`. A missing bound checkout needs recovery, not replacement by an empty directory.

## Choose the right path

| Situation | Workflow |
| --- | --- |
| First frontend for a new diary | `setup inspect`, then `setup create` |
| Another frontend using an existing v2 diary | `setup inspect`, then `setup join` |
| Upload-only device, including Linux | `collector configure`; no data clone or model setup |
| Another agent on an enrolled device | Register its real record root with `collector configure`; reuse existing endpoint bindings |
| Existing pre-v2 diary | Quit the app, inspect and apply `migrate-records`, then verify the migrated main configuration |
| Everyday use | Use the skill and [usage guide](USAGE.md) |

### Platform and local endpoint plan

1. Establish the actual OS; WSL follows Linux. Explain that an endpoint is the selected Agent platform's local account/record directory, not a TCP port or a conversation. The operating Agent can configure any explicitly selected local endpoint: for example, Codex or Claude Code can guide Claude Code upload-only enrollment. When local upload is selected, verify that adapter's actual native root and account; do not enroll unrelated agents/accounts as a convenience. A main setup still needs an explicit record-kind label with `--kind` when local upload is declined, but it does not need to locate or read that platform's transcript root.
2. On Windows/macOS, if not already answered, ask: **“Should this installation only upload (default), or organize the diary?”** Put upload-only first/preselected. Explain that uploading sends sanitized text, while organizing uses one selected processor to write the shared diary. For organizing, separately ask whether this local endpoint should upload; organizing without local upload is valid. An unanswered question does not authorize organizing or local enrollment. Adding an endpoint does not change existing choices. On Linux ask: **“Upload once now (default), or get instructions to start continuous uploading yourself?”** Linux only uploads.
3. Reuse one complete scripts installation, private diary repository, machine identity and current main binding. Each later endpoint can be configured from the current supporting Agent conversation, reusing that installation on the same host. Separate roots/accounts have separate endpoints. Record submitted choices with the returned labels/IDs in `.local/INSTALLATION.md`; do not invent an endpoint `role` field. The central processor remains installation-level.
4. Explain lifetime before starting work: Windows/macOS upload and integration run only under the native tray/menu-bar icon, including upload-only installations. No external watcher, scheduled task, LaunchAgent or login service is created. Linux offers a finite skill upload or user-started `nohup`; prepare exact commands but never execute its persistent launch. One device uploader covers the preconfigured roots. Inspection/configuration does not start collection or integration.

The main profile is the installation's integration entry, not a model attached to every record endpoint. Adding an upload-only source means registering its actual platform/root in the shared collector and keeping the existing main binding/central processor. If a main installation already exists, reuse it; do not rerun `setup join --kind ACTUAL_AGENT_KIND` merely because the current conversation uses another Agent. Main `--source` and raw endpoint IDs are distinct. Changing the main binding or role requires the user's actual request and the documented recovery checks.

Initialize the shared private repository on the designated integration device first. Uploaders require its remote v2 protocol; saving their local configuration does not initialize it. The usual installation has one integrating device and any number of upload-only devices. A running uploader needs no continuing Agent session and never summarizes its own source. The central processor organizes all arrived endpoints. Multiple explicitly configured main frontends are supported by shared leases and remote commit checks, but are not required for adding devices.

A new organizer must choose its central processor, or explicitly defer it with `--backend none`; omission is a missing decision. Existing configurations retain their processor, including an intentionally empty selection. Collection must not wait for a per-source model, an old-history scan or a first model response. If the user requested automatic central organization, finish configuring an autonomous processor or report that part as pending; an unconfigured/session-only processor does not provide unattended integration.

## Start with a request

Use the role already selected by the user; otherwise ask the short platform question above. Upload-only is the default. Never promote an uploader into main setup to satisfy status. If no diary repository exists, explain: First choose one Windows/macOS endpoint to organize the diary and create its private repository; then provide that address here. On Windows/macOS offer that explicit role choice without silently choosing it. On Linux leave enrollment pending until the initialized repository is available. The scripts repository is not the diary repository. GitHub sign-in and access checks keep their existing workflow: guide the user through their own normal terminal/browser authorization, never ask for a token in chat.

Run `node agent.mjs setup inspect --kind <actual-kind>`, then `node agent.mjs collector status` for the collector view. Inspection does not enroll a writer, collect conversations, call a model, synchronize or open the app. Main inspection reports the selected main repository and missing main choices; its `role: main` or `not_configured` does not invalidate an enrolled uploader. The source platform follows the real records, independently of the chat's model or the backend chosen for integration.

### Release source

After choosing the installation container through the [location gate](INSTALLATION_CHOICES.md), obtain the complete [AiHao8006/VibeDays](https://github.com/AiHao8006/VibeDays) `stable` checkout or a verified Release package. Use `main` only for development. Clone into the user's chosen absolute `VibeDaysScripts` destination independently of the chat's working directory; check access first and use normal sign-in if the selected repository requires it. Keep the launcher beside its scripts/resources/runtime. An explicitly selected authorized alternative repository remains valid.

```text
git clone --branch stable --single-branch https://github.com/AiHao8006/VibeDays.git <selected-absolute-scripts-directory>
```

Replace the destination with the submitted path. Updating an existing installation follows its configured branch/upstream and does not silently switch channels. Read [the update rules](AGENT_START.md#acquire-and-update-the-scripts). Scripts are separate from the user's private diary repository; upload-only devices use the API without a full data clone. Follow [the Linux runbook](LINUX_UPLOADER.md) for local tools, selected source roots and private-data authentication.

## Decisions and responsibilities

| Item | Required decision or behavior |
| --- | --- |
| Diary repository | The user's own dedicated private GitHub repository on `main`; reject ordinary code repositories and incompatible nonempty targets |
| Device role | A frontend/main installation or an upload-only collector |
| Organizer local upload | Explicit yes/no choice; `--upload-local no` creates no local endpoint and requires no initial-history selection |
| Local endpoints | Actual platform and record root; never copy another device's `.local` or writer identity |
| Initial history | Require the submitted native-choice answer: last 7 days, last 30 days or all available records; persist its absolute start once, then collect incrementally |
| Integration processor | A new organizer selects a backend or explicitly chooses `none` to defer; upload-only never asks for a processor |
| Privacy | Upload only sanitized plain user/final-answer text, with deterministic secret masking and bounded truncation; read [PRIVACY.md](../PRIVACY.md) |
| Evidence | Distinguish configured collection, accepted upload, real model output, published integration and browser rendering |

Endpoint IDs are generated from a persisted device UUID, canonical platform ID and monotonically allocated slot: `d<32-lowercase-UUID-hex>-<platform>-<slot>`. Human labels use device-name_platform_slot. Retrying the same local binding keeps its endpoint, writer and baseline. Renaming a label never changes identity. Register through `collector configure`, rather than editing generated identity references in the unified document.

The default upload interval is one hour and can be changed through supported collector settings. Deterministic filtering runs before UTF-8 truncation at 64 KiB per message, preserving the first 48 KiB and last 16 KiB at the maximum setting. Attachments, images, reasoning, tools, injected instructions and unfinished/ambiguous assistant output are excluded. Filtering favors privacy and may mask harmless tokens; it cannot guarantee detection of every secret. See [DIARY_STORAGE.md](DIARY_STORAGE.md) for shard, queue, retention and capacity bounds.

### Executable processing choices

Only the integrating frontend needs these settings. Source identity remains independent: Cursor records processed by a local Codex CLI are still Cursor records.

| Backend | Supported selection | Requirement |
| --- | --- | --- |
| `codex-cli` | `luna-latest` / `high`, or a supported concrete Luna pin | Usable local Codex CLI and the selected account |
| `openai-api` | `luna-latest` / `high`, or a supported concrete Luna pin | Private trusted URL/key and a synthetic connection test; [API guide](../processing/backends/openai-api/README.md) |
| `xai-api` | `grok-4.7` / `low` | Locally configured xAI authentication; [backend guide](../processing/backends/xai-api/README.md) |
| `agent-session` | `composer-2.5` / `default`, `fast: false` | A real matching Composer conversation with Fast off; producer-attested evidence |
| `agent-session` | `grok-4.7` / `low` | A real matching Grok conversation; producer-attested evidence |

For a new organizer, offer Codex Luna by default and Luna with an API key as an alternative, both using the latest available Luna and high reasoning. Other supported choices and explicit deferral remain available through a follow-up choice. Do not select a paid backend merely because it is available. API credentials belong in the private backend file, never chat or tracked configuration. Users can later ask the Agent to change the main processor through `processing`; follow its restart requirement.

Session processing cannot run autonomously from the frontend or hourly timer. The Agent fulfills each script-generated request with the selected real model, imports the bound result and resumes. The script cannot switch the live chat's model or Fast toggle. Preserve actual producer identity; do not substitute a different model or fabricate receipts. See the [session protocol](../processing/backends/agent-session/README.md).

### First upload imports the selected existing history

Before registration, ask through the Agent’s native choice tool: last 7 days (`7d`), last 30 days (`30d`), or all available records (`all`). No submitted answer means no new endpoint allocation. Pass the actual choice with `--history`; the selected time/start is persisted once and does not slide on restart/retry. Later messages in existing sessions remain eligible. Explicit legacy `from-now` stays compatible but is not the ordinary new-user default. Diary dates retain the 04:00 Asia/Shanghai boundary. See [initial history import](INITIAL_HISTORY.md), including safe `collector import-history` for already registered endpoints. Layout migration itself still preserves existing diaries/human choices and never fabricates original prompts from summaries.

## Two setup flows

### Windows/macOS first configuration

The Agent guides every missing decision using the host's native choice UI. Do not ask the user to supply JSON, internal source IDs or standard record paths. Preserve already submitted answers.

1. Reuse an existing installation or complete the [location choice](INSTALLATION_CHOICES.md) and runtime checks. Inspect main setup and collector status. Choose **upload only** or **organize the diary** unless the request already makes that role explicit. An organizer can receive other devices' records without uploading this endpoint.
2. Resolve the diary destination through **create my private diary repository** or **use my existing diary**. For a first-time user with no repository, guide normal GitHub sign-in, obtain the account and chosen repository name, and use `setup create --owner ... --repository-name ...`. This creates a dedicated private data repository and initializes its v2 protocol; the scripts repository is separate. For an existing diary, verify private write access and use `setup join --remote ...`. Reuse usable authenticated GitHub CLI or trusted local tools; explain any terminal/browser authentication prompt and have the user enter credentials there. Upload-only needs an organizer's already initialized repository; do not silently promote it.
3. On an organizer, choose **Codex Luna** or **Luna with my API key**, with supported alternatives or explicit **configure later** available. Use the corresponding `--backend`; explicit deferral is `--backend none` and leaves integration pending. For Codex, verify the actual local CLI and account through its [backend guide](../processing/backends/codex-cli/README.md). For API, run `processing --api-init`, give the returned private file path, have the user edit the URL/key locally, then run `processing --api-test` after they save. Explain that the sample test can consume API credits and sends no diary history. Follow the [API guide](../processing/backends/openai-api/README.md), preserve concrete model pins, and report unavailable credentials or a failed test without claiming model readiness.
4. On an organizer, separately ask **upload this selected local endpoint?** Pass `--upload-local yes` or `--upload-local no` to create/join. A yes answer requires the actual record kind/root and a submitted **last 7 days**, **last 30 days** or **all available records** choice, passed as `--history 7d|30d|all`. A no answer still supplies the selected main profile's `--kind`, enrolls no local endpoint, and needs no transcript-root inspection, `--record-root` or history range. Upload-only enrollment uses `collector configure` and the same required history choice, without a processor question. Never derive the source platform from the operating Agent or central backend.
5. Complete create/join or collector registration, reread effective status and return the private repository URL. Configure only selected optional features for a main installation. Start/reuse the native tray/menu-bar owner through the supported `open` route; an organizer uses its browser, and a pure uploader has no diary page. Follow reported restart requirements when adding endpoints to an already running owner.
6. Verify the observed owner, scheduled endpoints and actual upload results. The scheduler rechecks each saved fixed 7d/30d/all scope on subsequent upload rounds, including newly available eligible records and completed answers, without sliding its start or asking for a new range. Use a supervised upload or `setup resume` when verifying the selected history; check `pending`, `has_more` and scoped deferred coverage. Empty eligible input is valid. A configured backend, tray icon or successful upload alone does not establish a completed diary integration. Return pending authentication, processor or integration work explicitly.

For example, a first-time user can choose organizing in Codex, select Codex or API, create their private repository, and decide whether Codex records should upload from a fixed 7-day/30-day/all scope. Later, from either Codex or Claude Code, they can explicitly select Claude Code upload-only and follow [adding an endpoint](#add-an-agentdevice-to-an-existing-diary). The existing central processor continues organizing every received endpoint.

### First personal diary

1. Inspect the installation and actual selected agent kind. Choose only the missing private repository, installation role, central processor and local-upload decision through the desktop walkthrough above.
2. `setup create` creates or validates a private target, initializes the v2 protocol and main profile, and prepares the main frontend's checkout. `setup join` binds a compatible existing target. A main checkout with dirty files or unpublished commits is preserved and requires Agent reconciliation.
3. Supply the selected `--backend` (or explicitly deferred `none`) and `--upload-local yes|no`. Only a yes choice registers the selected native collector and requires the submitted initial-history range. Check `collector status` before registering it again. Enable intended uploads explicitly if an existing collector configuration was disabled; do not override an intentional pause without resolving the user's choice. Configuration performs no diary model call. Missing model authentication does not revoke a successfully enrolled uploader.
4. Register skill discovery, preserving the installation's data directory and identities. Configuration returns `configured`; it does not claim a completed first integration or browser rendering.
5. Run `setup resume` to verify available input within the submitted history scope or received from other endpoints. It performs configured local model-free upload, pulls available data, and integrates actual unconsumed input when a processor is configured. Only completed publication, transfer and readable diaries establish first-run verification. An empty scope remains `configured_empty`; retain the saved history choice for later rounds.

Return the initialized private repository URL for enrollment on other devices, the configured processor and its automatic/session behavior, local collector state and any pending work. Start/reuse the native frontend through the skill's supported opening path when requested; closing its browser leaves eligible background uploads/integration running. Handle optional-feature choices only for this main installation, using returned questions. Keep unspecified features off.

Fresh v2 diaries default to `diaryRetention: "latest"`: every current project/date remains available, while superseded publication versions are removed to bound storage. This does not delete older diary dates. An existing repository's explicit preference is preserved; `all` retains obsolete versions and can eventually reach a capacity block. Published-version retention, the 90-record-day raw window and Git history compaction are separate policies.

### Add an agent/device to an existing diary

Ask the current supporting Agent to add the explicitly selected endpoint; opening that endpoint's own Agent conversation is optional. For example, Codex or Claude Code can both configure Claude Code upload-only. Reuse the same private repository and, on the same host, the same scripts installation and tray. Ask only the selected endpoint's missing role/root/repository/history choices. Upload-only uses the sequence below. If the user explicitly chooses organizing and there is no main profile on this Windows/macOS installation, use `setup join` (or `setup create` for the first diary) with the required processor and local-upload choices. If a main profile already exists, preserve its binding/processor and explain that it already organizes every received endpoint. Do not create a second model, data clone or main binding when adding a source. A normal `start --kind ... --plan` opens the established installation; use collector inspection/registration explicitly when adding a new source.

For example, from Codex or Claude Code beside the existing installation, after verifying the selected Claude root:

```text
node agent.mjs collector configure --repository YOUR_ACCOUNT/MyVibeDaysData --history SELECTED_HISTORY --register '{"platform":"claude","recordRoot":"/ABSOLUTE/EXISTING/.claude"}' --set '{"enabled":true}'
node agent.mjs collector status
```

The Agent substitutes the real adapter-verified root and shell-safe JSON; novices do not need to determine these paths. Claude Code uses its actual configuration directory containing `projects/`, normally the user's `.claude` or explicit `CLAUDE_CONFIG_DIR`; read [its adapter guide](../agents/claude/README.md). Do not create a missing directory to pass validation, discover another account implicitly, or bind Claude to a Codex main source ID. `--register` accepts one object or array, not repeated flags. Refresh the running tray when configuration requires it and verify the new endpoint is scheduled without a second uploader. Claude upload-only needs no Claude integration model, API credentials or main skill discovery.

### Upload-only devices

This path applies to any supported host and is the only setup role offered on Linux/WSL. Install the complete scripts and a verified Node 24+ runtime, usable Git/GitHub authentication, and access to the **same already initialized private repository**. No main profile, data checkout, integration-model login, optional features or recurring summarizing Agent is required. Existing Git credential-helper authentication is reused in memory when available; no token is copied into command arguments or configuration. If authentication is unavailable, identify the normal owning app/system sign-in prompt and explain what triggered it; the user enters credentials there.

1. Inspect the installation and `collector status`. Confirm the same private repository and this endpoint's actual native root; read its adapter guide. Reuse identity/baseline on retry. Verify GitHub authentication/access using the established normal sign-in guidance.
2. Configure the collector with `enabled: true` and explicit platform/root registration. `--existing-sources` is only for a separately selected migration of already configured profiles, not routine new enrollment. Configuration writes local state only; no model or remote upload.
3. Re-read `collector status`. On Windows/macOS start/reuse the tray owner and use the skill upload route under its supervision; on Linux run the skill's `collector once` directly. Check actual accepted-head results, per-endpoint errors and pending/deferred coverage. No eligible available material within the selected saved scope is a valid empty scan. Check `pending` and `has_more` before claiming the historical import is complete. `RECORDS_PROTOCOL_REQUIRED` is an organizer prerequisite; do not initialize a competing diary here.
4. Windows/macOS: verify the native owner and scheduled endpoint; leave no external watch. Linux: finish after the finite upload unless the user requested background instructions. If so give exact start/status/stop commands for the user to run and report **awaiting user start** until the process/results are observed. Give the actual endpoint log path and recovery instructions.

Replace placeholders with verified actual values and the host shell's safe quoting. `SELECTED_HISTORY` is the submitted `7d`, `30d` or `all` choice:

```text
node agent.mjs collector status
node agent.mjs collector configure --repository YOUR_ACCOUNT/MyVibeDaysData --history SELECTED_HISTORY --register '{"platform":"ACTUAL_AGENT_KIND","recordRoot":"/ABSOLUTE/NATIVE/RECORD_ROOT"}' --set '{"enabled":true,"intervalMs":3600000}'
node agent.mjs collector status
```

The collector uses the GitHub Git Data API and updates only owned endpoint paths, without cloning the data repository. Competing commits cause bounded retries; conflicts preserve pending work for recovery. Accepted upload proves transfer, not diary generation. Do not run main `setup create/join/resume`, select a model or demand central `ready` for upload-only. Pure collector enrollment needs no main skill discovery: load the complete project skill by path for future uploads. A bare skill's main-onboarding request does not authorize converting an uploader.

### Linux / WSL background upload

Complete [Linux preflight](LINUX_UPLOADER.md) with this user's credentials, verified runtime and actual native root. The wrapper `bash scripts/linux.sh` defaults to read-only status; `once` is finite and `watch`/`start` is the upload loop. For one-time use, run the project skill's `collector once` and return its bounded result, including any backlog/deferred records. No process remains running after that command.

For continuous uploading, the Agent must **not execute `nohup`, detach a shell or install a daemon**. Supply a ready-to-paste block with actual absolute paths and say: “Run this in your own terminal to keep uploading.” The following is an Agent template, not a novice's path-finding exercise:

```sh
vd_scripts='/ABSOLUTE/PATH/VibeDaysScripts'
vd_node='/ABSOLUTE/PATH/TO/node'
vd_watch="$vd_scripts/.local/collector-watch"
umask 077
mkdir -p "$vd_watch"
cd "$vd_scripts" || exit 1
# Check existing PID/start time/full command first; do not launch a duplicate.
nohup "$vd_node" "$vd_scripts/agent.mjs" collector watch </dev/null >"$vd_watch/output.log" 2>&1 &
vd_pid=$!
printf '%s\n' "$vd_pid" >"$vd_watch/pid"
ps -p "$vd_pid" -o lstart= -o args= >"$vd_watch/process.txt"
printf 'Uploader PID: %s\n' "$vd_pid"
```

Use the same user/tools/authentication environment as the verified single upload. Explain any credential restoration mechanism by variable names only; never include secrets in a command/log/handoff. After the user starts it, verify PID, start time, full command and first real structured result. The bounded endpoint `upload.jsonl` records the executing PID; `collector status` returns log locations and watcher evidence. Saving config or printing commands is not running evidence.

Give an exact `ps -p ACTUAL_PID -o pid=,lstart=,args=` check and `kill -TERM ACTUAL_PID` stop command. Tell the user to compare the live identity with saved evidence before stopping; a reused PID must not be signaled. Observe exit and lease release. Never use `pkill node`. Restart preserves root/identity/baseline and is again user-started. One watcher covers all registered roots; no separate watcher per endpoint.

`nohup` can survive terminal/SSH closure where host policy allows it, but does not recover after reboot, WSL shutdown or failure. Do not imply autostart. Its redirected console `output.log` needs size checks and stop/rotate/restart maintenance; structured endpoint logs rotate automatically. Stop and verify the watcher before script/runtime updates even when its per-round lease is absent. Idle leases do not prove exit.

### Windows / macOS background upload

Use the native tray/menu-bar owner for **all installations, including upload-only**. It schedules the preconfigured roots and, when explicitly configured, the central organizer. Opening the icon never discovers/registers new endpoints. Do not create a separate `collector watch`, hidden standalone Node uploader, `nohup`, scheduled task or LaunchAgent. Before migration, stop a verified legacy external watcher by matching PID/start time/full command; preserve identity and queues.

Use the skill's `open`/`service open` route or the bundled EXE/APP. Upload-only opens the icon without a diary page. Verify `service status` and actual endpoint results. Explain: open VibeDays to run; closing the browser keeps it running; icon Pause/Resume suspends/continues; icon Quit stops owned work; reopen VibeDays next time. No icon means no upload/integration, and reboot/login autostart is not implied. On macOS satisfy the [native-build guard](DESKTOP.md) first; a stale/unusable App is a pending prerequisite, never a reason to start an external uploader.

### Endpoint logs and final handoff

Every endpoint has private local logs at `.local/records/endpoints/<endpoint-id>/logs/upload.jsonl` and, on the organizer, `integration.jsonl`. `collector status` returns absolute paths; present the actual endpoint path rather than requiring the user to find a generated ID. Logs retain timestamps, executing PID/start time, safe state/error codes and counts, never conversation text, model prompts or credentials. Each log has a current file and one backup, at most 1 MiB each. Endpoint processing and final central publication/transfer are separate evidence states.

Return a short handoff in the user's language: endpoint label; upload-only or this installation's organizing role; repository URL; tray running / one-time finished / awaiting user command; actual latest result and pending coverage; absolute log path; next action. Include authentication/native-build blockers honestly. Keep exact commands/PID evidence in `.local/INSTALLATION.md`. Do not claim running from configuration, diary generation from upload, or upload success from an empty configuration probe.

## Public commands

Replace `SELECTED_HISTORY` with the submitted `7d`, `30d` or `all` choice, not a default. Run from the complete scripts directory, substituting its verified Node executable and the selected record platform for `ACTUAL_AGENT_KIND`. The `codex-cli` backend below is one processor example, independent of the record platform; choose the user-approved supported backend instead when applicable. A new main/source binding requires an explicit kind; existing bindings are reused when the option is omitted:

```text
node agent.mjs setup inspect --kind ACTUAL_AGENT_KIND
node agent.mjs setup create --kind ACTUAL_AGENT_KIND --upload-local yes --history SELECTED_HISTORY --repository-name MyVibeDaysData --owner YOUR_ACCOUNT --backend codex-cli --model luna-latest --reasoning high
node agent.mjs setup join --kind ACTUAL_AGENT_KIND --upload-local yes --history SELECTED_HISTORY --remote https://github.com/YOUR_ACCOUNT/MyVibeDaysData.git --backend codex-cli
node agent.mjs setup status
node agent.mjs setup resume --no-open
node agent.mjs setup result --request EXACT_PRIVATE_REQUEST_PATH --result PRIVATE_RESULT_FILE
node agent.mjs setup features --source ACTUAL_MAIN_SOURCE_ID
node agent.mjs setup features --source ACTUAL_MAIN_SOURCE_ID --set '{"todo":true,"milestones":false,"heartbeat":true}'
```

`create` may use `--remote` for an owned empty or compatible private diary target. `--record-root` selects the actual local native endpoint; `--records` additionally binds an adapter-supported genuine private export, such as the ChatGPT response envelope. Other adapters may require their documented import/checkpoint workflow before upload; a path alone does not normalize an arbitrary export. Unknown frameworks require their authentic adapter/import workflow rather than guessed native support. `--label` and `--port` are optional. `--skill-scope project|user` controls discovery; user discovery is the default, and its link is the only discovery write outside the installation. `--no-open` suppresses the resume operation's browser request. Create/join itself returns configuration status without opening.

`setup result` accepts the exact private request path returned by the central processor. Its source may be an endpoint with no independent profile. Import verifies the main installation, endpoint metadata/writer, pending pointer, selected model/effort, producer, hashes, schema and private result location. Keep the request's actual endpoint/platform; do not rewrite it to the main profile or use an old per-source model command. A legacy prompt hash is accepted only when the saved pending request identifies its exact path. Different results for the same request are preserved as a conflict. Import is one stage; run `setup resume` or the originating feature continuation afterward.

For an organizer that does not upload this local endpoint, supply `--kind ACTUAL_AGENT_KIND --upload-local no` and omit `--history` and `--record-root`; the selected main record-kind label stays independent of the processor and does not allocate an endpoint. Do not inspect transcript roots when local upload is declined. A fresh organizer must select `--backend`; explicit `--backend none` defers integration and must be reported as pending. Repeated create/join preserves matching bindings and submitted local-upload/history choices; use public collector actions to add a later endpoint or widen its history. Status and startup's local inspection do not process records. A migrated main profile with a valid protocol can open its existing diary even without a new onboarding binding; historical diaries alone do not establish v2 first-run model evidence. Ordinary operations retain menu routes 1–7 and no Web setup form is added.

`setup features` retains the installed descriptors' optional-feature follow-up. Use returned IDs and questions rather than assuming example modules are installed. Explicit boolean selections initialize the selected features; missing/declined choices remain off. Partial answers and successful checkpoints persist. `--no-open` retains the first-open follow-up until an ordinary successful opening. Model-backed initialization uses published evidence and the already selected processor; an empty Todo board needs no invented tasks or model call. A pending session result imports through `setup result`, then resumes the originating feature workflow. Fresh returned menu and settings are authoritative; a page-update result is not browser-rendering evidence.

## Known collection and real exports

Read the installed adapter's guide: [Codex](../agents/codex/README.md), [Cursor](../agents/cursor/README.md), [Claude Code](../agents/claude/README.md), [ChatGPT](../agents/chatgpt/README.md), or [authentic imported records](../agents/imported/README.md). Claude Code uses canonical platform `claude` and its actual configuration root containing `projects/`; enroll it with `collector configure --register` beside the existing main profile. A Claude source needs no Claude model configuration. New collector registrations reject unknown native kinds unless they explicitly select `recordAdapter: "imported-records"` and follow the genuine-export import workflow. Existing fallback bindings remain preserved on retry. ChatGPT acquisition remains explicit/manual through an environment exposing the required desktop tools (for example desktop Codex); timers upload only already imported new material. Native collectors read agent-owned history/settings without modifying them.

An empty scan within the selected saved history scope is a valid verification result. Test parsers with isolated synthetic files, never upload those files as personal records, and never hand-edit an existing baseline to manufacture a first upload. For a requested historical import use `collector import-history --source <endpoint> --history 7d|30d|all`; it preserves identity and checkpoints. Starting a new agent conversation for end-to-end verification requires the user's selected test scope. VM/container bridges are environment-specific setup work; they are not implied by support for their underlying agent's native format. A mirrored root must have explicit freshness evidence so an unreachable original cannot be reported as a fresh empty scan.

Exports must preserve genuine IDs, session relationships, timestamps, projects and user/final-answer text. Report actual coverage and known limitations; do not invent dates, missing answers or reconstructed history. Whole-account coverage can remain unknown without proving a specific missing conversation. Undated assistant replies stay deferred until real dating evidence exists. Missing attachments do not themselves mean missing text. Keep export files and temporary checkpoints in ignored private installation storage. Fixtures, examples and manufactured summaries must never be uploaded as conversations.

## Completion and recovery

| State | Meaning |
| --- | --- |
| `not_configured` | Choose the repository and role after inspection |
| `configured` | Main/configuration is enrolled; real incremental integration remains unverified |
| `configured_empty` | No unconsumed raw input has arrived; retain the enrollment baseline |
| `awaiting_agent_result` | Fulfill and import the exact selected-model request, then resume |
| `action_required` | Preserve successful stages and resolve the reported requirement |
| `ready` | A real new-input integration was published, synchronized and read successfully |

An unavailable endpoint upload does not prevent processing other received records, but the overall operation remains pending. Offline work retains the prior diary and checkpoints. Branch/writer conflicts go to the Agent and preserve both versions of conflicting human choices. Ordinary collection/sync never force-pushes. Main-only approved capacity/history maintenance is a separate fenced operation; deleting raw files does not erase their Git history. See [DIARY_STORAGE.md](DIARY_STORAGE.md).

After configuration, `$vibedays` uses a read-only startup preview and pinned execution. Opening delegates to the native tray/menu-bar app and configured browser, then returns the menu. Eligible autonomous processors may integrate on opening or hourly; model-free uploads run independently. Missing/session-only processing preserves diary reading and local editing. Tray Pause cancels collection/model/network work while local reading/editing stays available; Quit stops all supervised work. See [desktop lifecycle](DESKTOP.md) and the [skill onboarding reference](../.agents/skills/vibedays/references/onboarding.md).

## Prepare a separate public-release candidate

For development, read [CONTRIBUTING.md](CONTRIBUTING.md) and the [architecture guide](ARCHITECTURE.md).

Maintainers can prepare a clean runtime candidate with `node scripts/release-prepare.mjs --output <new-project-local-empty-directory>` and optional `--public-url <confirmed-release-target>`. Relative output paths are resolved inside the diary workspace; the tool refuses nonempty outputs, directory links, private runtime trees and token-like literals. It copies the bounded runtime allowlist, generates new-user distribution guidance, checks relative imports/resources, and writes SHA256/size bounds in `release-manifest.json`. Optional extensions default to the descriptors' public distribution selection; `--features none` or a comma-separated list selects a different set. Private extensions are excluded unless selected. An unknown public URL remains a clearly pending placeholder. For an existing manifest-managed installation, use the [checked local update procedure](CONTRIBUTING.md#update-a-manifest-managed-local-installation) to preserve private modules and stop on local changes.

Use `--platform linux --features none` to prepare a minimal complete upload-only scripts package from any development host; Linux supplies its own verified Node 24+ and gh tools as described in [the runbook](LINUX_UPLOADER.md). Other supported platform values are `win32` and `darwin`; omitting the option uses the preparing host. Package creation does not validate native Linux behavior.

This command prepares local review files only. It does not create a public repository, change visibility, push code or publish the current private repository/history. Review the candidate and confirm the separate release target before publication. Do not publish the development checkout or its personal handover/verification history.
