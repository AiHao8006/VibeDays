# VibeDays operations

Use the absolute public skill `scripts/diary.mjs` path as `<diary>`. Read [AGENT_START.md](../../../../docs/AGENT_START.md), [USAGE.md](../../../../docs/USAGE.md) and the requested module guide for current implementation details. This reference routes user operations; it does not grant extra publication, source-history or model authorization.

## Desktop startup and default AI

The native VibeDays.exe/VibeDays.app owns upload, central integration, transfers, the Web service and declared feature background work. The configured browser is the ordinary main interface; no terminal, hidden duplicate service, embedded browser or read-only replacement is an opening fallback. Repeated launches reuse the verified owner. Closing a browser tab leaves the owner running; total Pause cancels current background/model/network work and blocks new dispatch while retaining local edits. Quit enforces the native two-second deadline. Restart validates completed work and replans unfinished input.

A bare invocation first runs `start --kind <actual-agent-kind> --plan`, follows setup when needed, then executes its unchanged pinned plan. Default refresh-open/sync-open returns after the frontend handoff and includes the dynamic menu. The frontend invokes the same heading sync handler. Do not run a duplicate foreground operation or poll a handed-off action. A handoff is not synchronization completion. `--no-open` defers browser-owned work.

Uploader execution is model-free and independently configured. Central automatic refresh requires an explicitly configured autonomous processor. Preserve the actual backend/model/effort and existing pins; never silently substitute a model. A session-only processor requires the usable matching agent session and real continuation, with no automatic Web model claim. New upload-only devices require no model or data clone.

## Tray controls and grouped menus

Present the returned menu section headings and all available actions. Numbers 1–7 remain fixed; extensions, sources and maintenance keep dynamic numbers. `service` opens a separate numbered submenu. Its replies use that submenu's returned action/number, through `service --choice <value>`.

All tray actions are agent-accessible: `service status|open|open-config|pause|resume|restart|quit`. Restart and quit wait for verified completion; report a timeout as unverified rather than successful. Use `open` when stopped. Do not kill processes or use computer clicks as the normal control route. Settings that need restart can use `service restart` when applying them immediately is authorized.

## Unified private configuration

Use `configuration` for current effective settings and field ownership. `configuration --export` creates/refreshes the dedicated private editing document. Preserve wrapper notes, unknown fields and pending edits; change only the supplied settings, then `configuration --check` and `configuration --apply`. Inspect partial/incomplete apply results and verify fresh effective values. A saved document alone does not apply it.

`settings.records` exposes the current catalog's supported knobs such as enabled/paused state, interval and byte limits. Generated `reference.record_endpoints` is read-only; retention policy and generated identities are not editable through that group. Register/change bindings with `collector configure`, retaining generated device/writer/native identities. Model choices remain central processing configuration, credentials in their separate private files. A changed owner schedule requires the reported restart; do not claim hot application merely because JSON was saved.

`collector configure --repository <owner/private-repo> --existing-sources --set '<JSON>'` enrolls selected existing profiles. `--register` accepts explicit platform/root bindings; it is not permission to discover unrelated sources. For each new endpoint require the user’s submitted native-choice range (`7d`, `30d` or `all`) and pass it with `--history`; persist the resulting start once. Previously enrolled endpoints can use finite `collector import-history --source <endpoint> --history 7d|30d|all`, preserving original baseline, accepted chain and known messages. See [initial history import](../../../../docs/INITIAL_HISTORY.md). Local machine-fingerprint verification blocks copied private configuration from using another device's endpoint. Platform slot high-water marks survive removed entries.

## Manual conversation collection

Automatic startup/tray/timers never invoke ChatGPT desktop conversation tools. Read the installed [ChatGPT guide](../../../../agents/chatgpt/README.md) and [collection procedure](../../../../agents/chatgpt/COLLECTION.md) only for an explicit ChatGPT acquisition request. Preserve actual envelopes/cursors, account endpoint, acquisition window and transfer audit. Import/upload already acquired records without a model; central refresh subsequently integrates them. Other adapters keep their own acquisition and formal-completion rules.

Only genuine human prompts and completed formal replies upload. Unknown/active final state remains deferred with scoped counts. A finished progress message is not a formal answer. Preserve IDs so later completion evidence can admit the same message once; no LLM guesses or synthetic replies. Missing attachments and unknown account coverage alone do not mean missing dated records.

## Supported settings

- `browser`: `system` (default), `chrome`, `edge`, `firefox`, or macOS-only `safari`; use returned platform choices. A browser choice affects the next open and does not alter the OS default.
- `uiLanguage`: `auto`, `en`, `zh`. Auto follows the primary system language with verified Chinese font support and English fallback. Reply language and source-content language are separate.
- `port`: 1–65535. Respect service identity and reported restart requirements.
- `syncIntervalMs`: the independent model-free published/user-data transfer interval; 0 disables it. It does not select the uploader interval or central hourly model check.
- Uploader knobs: use `collector configure --set '<JSON>'` or the private editing document's `settings.records`. Defaults: interval 3600000 ms, message 65536 bytes, shard 1048576 bytes, upload 8388608 new bytes, outbox 134217728 bytes, retainedDays 90. Validation keeps configured limits bounded and nested.
- Installed-feature settings: discover through `extensions`, then read that module's declared guide. Missing enable switches are off. Preserve disabled/unknown data and stamps.

Apply only the user's selected values and verify a fresh read. JSON quoting must survive the actual shell; if needed use the public Node command function with an argument array rather than brittle string-built shell commands. Never place credentials in a command-line setting patch.

## Skill-only behavior

Read `skill-behavior` for current choices and descriptions; save only the selected ID/returned number. Main-menu replies and behavior submenu replies follow the last shown menu. Changing behavior affects the next bare invocation without immediately running the chosen data action. Default refresh-open hands an eligible integration action to the frontend. Foreground commands that start a stopped organizer open the ready diary once, while keeping their own work in the command; the page does not start another synchronization. Reusing a running owner does not open another tab. Explicit `--no-open` still defers the browser; upload-only trays have no diary page.

Menu routes 1–7 remain fixed. Push/3 uploads registered local raw text with no model. Refresh/4 centrally processes shared new records and merges projects. Sync/7 transfers existing published/user data without generation. Installed features and agents add dynamically numbered actions before management choices. Unknown commands fail, never trigger refresh.

## Startup preview and permissions

Inspect the actual source roots, local upload scope, central model inputs, selected backend/model/effort, private repository and enabled features in the current plan/status/configuration. Reuse established bindings and authorization. An expired/changed plan must be re-inspected rather than forced through a stale fingerprint.

Use normal host permissions for the exact public command. Explain a real source/model/private destination scope when consent is missing; do not hide synchronization under a webpage-only description. Do not request repeated consent for unchanged authorized work. A user-input button or plan is not a host privilege grant. A failed frontend/handoff launch is not permission to run the same action through a different hidden path.

## Selectable consent

When a human decision is actually required, prefer available asynchronous buttons or the host's native approval card. State the actual source/history, model/backend/effort, private target and data to upload. Await an affirmative answer for the dependent work; a preselected choice, silence or elapsed time is not consent. If automatic approval rejects a command, keep the exact category/reason, explain the rejected action and continue independent authorized work. Do not alter approval settings or reinterpret a denial as permission for an alternate launch.

## Restricted execution and failure recovery

Keep caches, temporary databases, queues, requests/results/receipts, configuration and credentials inside the installation's ignored private state. Original global agent databases/history/settings remain read-only. Do not reset another writer, change identity, overwrite active pointers, force-push ordinary data, or fabricate receipts to clear an error.

Reuse an authenticated GitHub CLI: an explicitly configured executable, then a trusted installation-local `.local/tools/github-cli/bin/gh` (gh.exe on Windows), then PATH. If a trusted CLI is needed, install it inside the already selected VibeDays installation/container, following [location and native choices](../../../../docs/INSTALLATION_CHOICES.md), never the unrelated code project hosting the chat. Do not copy authentication stores or mutate global auth. If login is needed, tell the user which normal GitHub/CLI prompt to use, what caused it and why; they enter secrets there, never in chat. Central API credentials likewise go through the backend's returned local key file. Continue independent work while login is pending.

Network failure preserves the bounded queue and accepted-head checkpoint. A lost acknowledgement is reconciled idempotently. Device mismatch, writer/hash divergence, branch conflict or unprovable history continuation requires an agent preserving both sides. Capacity errors retain explicit state rather than growing the queue forever. Unknown final answers remain deferred, not lost or silently published.

Explicit foreground refresh must report completed action, confirmed non-pending sync and usable matching integration. A raw upload has only an upload claim; plain sync has only a transfer claim. Browser-default handoff returns promptly without waiting for these. Pending, failed, stale, checking and read-only states must not become success prose.

## Script repository updates

On Windows/macOS pure upload, stop/restart the verified native tray owner for scripts/runtime changes; no external watcher is supported. On Linux, stop and verify the exact standalone watcher before updating, then provide the user’s restart command and verify the observed new process and result. The Agent never launches that persistent process itself. An idle watcher has no per-round collector lease; a clear lease or `restart_required: false` does not prove it stopped. Preserve the native root, device/writer, baseline, queue and normal credential restoration route. See [Linux recovery](../../../../docs/LINUX_UPLOADER.md#keep-one-watcher-and-leave-exact-recovery-commands).

Use `update-scripts --check` or the public clean-checkout fast-forward/manifest update. Dirty or divergent state is an agent task; preserve private modules/state and unbacked changes. Changed files report restart needs. A fresh checkout does not prove the running service changed. Scripts and data are separate repositories; upload authorization is not automatically code-push/release/hosted-CI authorization.

PR checks run automatically when a PR is opened or updated, with affected-platform checks when needed. Full Stable release validation and publication require maintainer direction. Use only standard runners, synthetic data and minimal permissions; preserve the zero paid budget. See [CONTRIBUTING.md](../../../../docs/CONTRIBUTING.md).

## Interface and content language

Reply in the user's latest substantive conversation language unless they specify another. Commands, menu numbers, model IDs and English docs are not a language preference. Preserve project names, fixed IDs, historical source facts and original content language. UI language changes use supported settings and are independent of diary language. Demo pages retain their reviewed language defaults and reset behavior.

## First service upgrade and later restarts

Inspect actual owner identity, idle/pending work and public restart requirements. Do not terminate an unrelated process because its port looks familiar. Stop/upgrade through the native owner and documented migration flow, preserving checkpoints. A changed configuration/file is not proof that the new process is serving it. Verify the restarted owner's identity and public status; an HTTP response alone is not rendered-browser acceptance.

## Platform startup

Windows/macOS use the shipped native tray/menu-bar entrypoint and configured browser. Prefer the verified bundled Node rather than demanding a global install. Linux upload-only use is `collector once` or `collector watch`, with cancellation handled by the public CLI and a device lease shared with any tray uploader. Windows/macOS pure upload also uses the native owner and runs no standalone watcher. On Linux offer one finite skill upload or instructions for the user to run nohup themselves; never detach a persistent process for them. Return endpoint log paths and PID/start/command evidence.

## Skill installation

Use the documented skill-link setup only when requested or within authorized setup. Preserve this skill's discovery path and installation binding. The independent vibedays-history reader installs no link and starts no diary setup merely by being read. A read-only operation never rewrites `.local/INSTALLATION.md`; during real configuration/recovery keep that private note consistent with inspected state.
