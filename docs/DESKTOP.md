# Desktop entrypoint

VibeDays uses the browser as its only main interface. Windows `VibeDays.exe` runs as a notification-area icon; macOS `VibeDays.app` runs as a menu-bar icon without a Dock icon. Neither application creates a log window, terminal, configuration wizard or repair panel.

**Release verification:** support is established by the selected Release’s exact commit and platform results. The Darwin worker rejects stale native fingerprints with `DESKTOP_NATIVE_BUILD_REQUIRED` before private configuration/service work. Build and verify changed native sources using [the Mac build guide](MAC_RECORDS_V2_HANDOFF.md); a static hash check alone is not native runtime acceptance.

## Open and stop

Before a first clone or configuration write, use the Agent's [installation location and native choice workflow](INSTALLATION_CHOICES.md). Offer resolved user application/Desktop paths outside the chat's current code project; the user's submitted choice authorizes that location without a second confirmation. An existing installation keeps its path. This setup selector belongs to the Agent host, not a new diary Web form.

Upload-only Windows/macOS installations use this same native owner without a main profile, model or data clone. They start the icon without a diary page. Only preconfigured endpoints are uploaded. All uploads/integration execute inside the owner’s worker/cancellation scope; standalone watch, hidden uploader processes and startup services are unsupported. No running icon means no upload or integration. Any supporting Agent can guide enrollment of an explicitly selected, verified local endpoint, including Claude Code upload-only from Codex or Claude Code. First setup asks the missing installation role, defaulting to upload-only; an organizer separately chooses its processor and whether to upload locally. Reuse the established installation/tray when adding endpoints; see [onboarding](ONBOARDING.md#windowsmacos-first-configuration).

Each endpoint keeps private bounded structured logs at `.local/records/endpoints/<endpoint-id>/logs/{upload,integration}.jsonl` (integration on the organizer). `collector status` supplies absolute paths and process evidence; logs retain PID/start time, safe states/counts/error codes, not conversation text or credentials.

After the platform build has been verified, double-click the application to start its local service and request the configured browser (initially the system default). The Windows icon's primary click opens the diary; its context menu contains the status, **Open diary**, **Open configuration file**, **Pause background work / Resume background work** and **Quit service**. A Mac App rebuilt from current source provides the same commands; the old checked-in prebuilt is not ready for v2. The interface language follows the saved `auto/en/zh` preference independently of diary language.

Windows also offers **Restart service** immediately above **Quit service**. It
uses the same bounded cancellation and shutdown as Quit, then starts a new native
tray and worker after the previous owner exits. Restart retains the selected
source, reads current configuration and scripts, and opens the ready Web frontend
once in the system default browser without replaying the original frontend action.
This restart opening does not change the saved browser preference; later ordinary
open requests still use that preference. It works
after the original launch request has been consumed. While restarting, menu
actions are disabled and the status shows **Restarting…**. If a replacement cannot
be launched, the current service remains available and the tray reports an error.

Storage layout v2 uses one installation-level native owner and ordinary frontend service, even when several endpoint profiles are configured. Repeated launches of the active profile reuse that verified owner and service, then request the diary URL again. Opening a different integration profile while it owns the installation returns `SERVICE_RESTART_REQUIRED`; an Agent can verify idle state and change the processor through a safe restart. A transient launcher does not create another service or silently use a different model. VibeDays does not search, activate or deduplicate browser tabs. The default browser controls whether the request appears in a new tab or window. Closing the browser leaves the tray service running.

The tray supervises the model-free record uploader, diary integration and frontend/user-data transfer together. **Pause background work** immediately cancels active collection, model and network work and stops new dispatch. Published diaries remain readable and local editing remains available; edits wait locally for the next synchronization. **Resume background work** starts a fresh cancellation scope and rechecks unfinished inputs. Pause lasts only for the current application session; quitting and opening again restores the configured schedules. Closing a browser tab does not stop any of these schedules.

If the first published-diary read fails, the page retries that read independently
of status polling, with delays increasing from 2.5 seconds to at most 30 seconds.
Only one content retry runs at a time; **Retry reading** remains an immediate
manual option between attempts. Recovery restores the saved reading position and
project labels before the usual eligible startup synchronization. Read retries
do not themselves collect records, call a model or transfer data. An expired demo
session requires a page reload rather than automatic reuse. Private diagnostics
distinguish connection, JSON, HTTP, timeout and presentation failures and retain
safe response timing/status metadata without response bodies or diary text.

The Day Card icon uses a flat-bottomed diary card, daily activity area and a
timeline at the left third. Windows uses charcoal/gray artwork on a light
taskbar and gray-white artwork on a dark taskbar, following system appearance
independently of app appearance. Changes apply without restarting the service.
The Windows launcher is Per-Monitor V2 DPI-aware and selects a native icon frame
using the taskbar window's actual DPI; 225% scaling uses 36px instead of stretching
a 16px image. Native frames cover 100%–400% in 25% steps.
macOS uses the same geometry as an AppKit template image so the system adapts it
to menu-bar appearance. Editable SVGs and generated resources live in
`desktop/assets/`; native builds need no image-generation service or renderer.

Quit immediately stops dispatch and cancels model calls, Git/network operations and retries. It permits only brief local commit cleanup within one two-second total budget. A native watchdog ends owned processes even when the worker, IPC, filesystem cleanup or status reporting stalls; errors never reset the deadline. The menu shows **Quitting…**. Cancellation is not successful synchronization. Restart reuses validated completed results, reads current source/configuration fingerprints and replans unfinished tasks. It never resumes a partial model stream or treats a leftover directory as completed work.

Invalid uploader settings remain visible in status while already-published diaries stay readable. Missing configuration, authentication failures, occupied ports, startup failures and other problems produce a short status: **Invoke the VibeDays Skill; an Agent needs to handle this.** The tray does not change authentication, repair repositories, retry model work or switch a model/destination. Use the skill in the coding agent for those operations. A browser opening request proves neither rendering nor completed synchronization.

## Agent service controls

Every tray action has a public agent route, without computer use:

`node agent.mjs service` lists the service submenu. Use `service status`, `service open`, `service open-config`, `service pause`, `service resume`, `service restart` or `service quit`; `service --choice <returned-number-or-action>` is equivalent. Use `open` to start a stopped owner. Pause/resume retain local reading/editing and share the native menu's cancellation behavior.

Commands verify the installation/source and owner lease, then use its private authenticated loopback channel. Browser origins, foreign identities and unsupported actions are rejected. Restart/quit request the native menu's existing bounded shutdown; the command waits for the old worker and native owner to exit. Restart additionally verifies the replacement owner and ready service. An acceptance receipt or timeout never establishes completion. Restart reloads current configuration without replaying a consumed frontend action. A running older worker without this channel needs one initial verified stop and current native build.

## Default processing

The selected source's **Open configuration file** menu opens `user-configuration.json` in its private runtime. This unified document includes current desktop choices, public preferences, installed modules' private options, path references and a generated field catalogue. Editing it does not automatically change the service: ask the skill to run `configuration --check`, then `configuration --apply`, and follow the returned restart requirements. Export/refresh preserves pending edits and unknown fields. See [private configuration](PRIVATE_CONFIGURATION.md) for the complete workflow and ownership rules.

The lower-level `desktop-settings.json` remains the compatible store for diary `processing`, `autoSyncOnOpen` and `browser`. It contains neither source/writer identity nor credentials or executable command strings. Its shape remains:

```json
{
  "schemaVersion": 1,
  "processing": {"backend": "codex-cli", "model": "luna-latest", "reasoning": "high"},
  "autoSyncOnOpen": true,
  "browser": "system"
}
```

Use `configuration` for the complete editing document, or the focused public command `processing` to read this store, `processing --set '<JSON patch>'` to change it, or `processing --clear` to remove the default AI. Supported combinations are `codex-cli: luna-latest/high` (or a concrete Luna pin), `xai-api: grok-4.7/low`, `agent-session: grok-4.7/low`, and `agent-session: composer-2.5/default` with `fast: false`. Composer standard with Fast off is recommended only for new Cursor session enrollment; existing choices and interrupted setup bindings remain unchanged. `default` records model-managed reasoning. Session processing requires the selected real model in a usable conversation, with Web model actions disabled; the script cannot switch Cursor's model/Fast toggle. Processing changes apply at the next application start; a running task retains its initial snapshot. Skill configuration reports restart requirements and does not restart unless the user asks to apply a change immediately.

A newly unconfigured installation never chooses an AI merely because Codex is installed or logged in. An established legacy Luna publication is explicitly migrated without changing its writer, source, history scope or destination. Missing/invalid configuration disables model work while keeping published diaries readable. Correct the configuration through the Agent. A session-based processor requires the Agent to continue; opening the app does not generate pending model work automatically.

`openai-api` also supports `luna-latest/high` or a concrete Luna pin. Prepare the [private URL and key](../processing/backends/openai-api/README.md) before enabling it. The app uses the selected API directly for automatic and manual diary actions.

With a configured autonomous CLI/API processor and automatic opening enabled, each page first reads published diaries, then starts the existing full synchronization control once. Running work is reused without queuing another run. The server enforces this policy for direct URLs, reloads and launch intents. Explicit model actions cannot silently fall back to an unconfigured implicit AI.

The model-free uploader checks the configured endpoints on this device at its saved interval (one hour by default). It uploads only sanitized user prompts and final assistant text; it never invokes a processor. Its GitHub API transaction reads the remote head and small endpoint/protocol metadata, then commits only this device's authorized endpoint paths. It does not clone the shared repository or download other endpoints' conversations. A device-wide collector lease is shared with the command-line uploader, so a tray and Linux command cannot duplicate a collector. Agent-owned record settings may be edited through the public configuration commands or their private file; changing the running schedule requires a restart.

Windows and macOS reuse the same fixed initial-history start and incremental
collector as Linux. Every scheduled round can recover previously unavailable
messages and later-proven formal answers within the saved scope, even after
the initial import reported completion. Unchanged accepted records are not
uploaded again. The selected 7/30-day range never slides forward with time;
Pause/Quit stops dispatch and reopening preserves its scope and checkpoint.
See [ongoing history checking](INITIAL_HISTORY.md#the-same-ongoing-check-on-all-operating-systems).

Separately, an eligible autonomous processor runs the ordinary integration workflow every hour. It checks remote increments rather than using local chat activity as its gate: another device's new records can require integration even while this device was idle. The workflow uploads this device's pending records without a model, pulls the shared data, fixes its input revision, organizes only new raw inputs, merges projects, publishes validated diary entries and then transfers published notes and user behavior. No new inputs means no diary model call. A failed endpoint upload does not discard the records that have already arrived; the overall synchronization stays pending until every required transfer succeeds. Real conflicts preserve both sides and ask the user to return to an Agent. Busy work is coalesced, and waking from sleep does not create a burst of missed hourly jobs. Read-only, local-only, demo and unfinished-setup services do not schedule integration. Missing, invalid or session-only processing disables automatic model work while leaving a configured uploader independent.

The integration schedule is independent of `autoSyncOnOpen`, which controls only page-opening synchronization, and `syncIntervalMs`, which controls only the published-data timer below. It remains active after `sync-open` or `--no-open` when the app's processing and destination are eligible. Startup plans disclose its model inputs and integrated-data upload scope separately from the immediate frontend action.

The existing model-free Git timer remains separate: when the diary destination is valid, it continues using the saved interval even without a configured AI. It does not collect history or call a model.

## Opening browser

On an organizer, a skill or command that starts a stopped tray opens the ready
diary once in the configured browser. Foreground upload, synchronization and
maintenance commands keep ownership of their requested work: that page does not
start another automatic synchronization or model call. Commands that reuse a
running owner do not open another tab. An explicit `--no-open` still defers the
browser, and upload-only installations continue without a diary page.

Choose the browser through Skill menu **6. Settings**, or edit `settings.desktop.browser` in the tray's unified configuration document and apply it through the skill. Supported values are `system` (default), `chrome`, `edge`, `firefox`, and `safari` (macOS only). For Chrome, the focused alternative is `node agent.mjs settings --set '{"browser":"chrome"}'`. It stays on this installation rather than traveling to other devices through Git. Existing settings without `browser` keep the system default. An applied browser choice affects the next opening request, including repeated tray opens, without restarting or changing the OS default. An unavailable browser reports an error and keeps the returned service URL. Browser executable paths and shell commands are not accepted values. Processing changes still require the next application start.

## Installation, updates and verification

The repository now includes `VibeDays.exe`, the official pinned Windows x64 Node 24.22.2 executable, its license and public runtime hashes. A Windows Git clone or GitHub ZIP download is ready to launch after complete extraction; no compiler or separate Node installation is needed. `scripts/open-demo.cmd` also uses this bundled runtime directly. Git and the selected AI backend retain their existing installation/login requirements for personal-diary setup and synchronization. Keep the full directory in a writable location. Private state and diary data stay outside the application bundle; moving the EXE alone does not move the diary or install its dependencies.

The repository also includes the ad-hoc-signed Universal macOS App and both official Node archives for macOS 13.5+ on Apple Silicon and Intel. First launch verifies and extracts the matching runtime locally; users do not need to build the App or install Node separately. See [download-ready macOS checkout](#download-ready-macos-checkout-135) for bundle verification, downloaded-app restrictions and platform acceptance limits. The build and package commands below are maintainer workflows.

Release downloads use `.zip` on Windows and `.tar.gz` on macOS/Linux. On Windows, extract the entire ZIP with File Explorer or `Expand-Archive`, keeping all supplied files together.

Install the complete extracted package directory in a writable, permanent location before opening it. On macOS, keep `VibeDays.app` beside its supplied `app/`, `core/` and other script directories; copying only the APP to `/Applications` does not install those dependencies. A downloaded APP can be quarantined and translocated to a randomized read-only location, where these adjacent resources are unavailable. This package uses an ad-hoc signature for integrity and Apple Silicon execution, rather than a Developer ID signature or Apple notarization. A successful CI launch does not establish Gatekeeper acceptance of an internet download. If the operating system blocks the downloaded package, ask the Agent to inspect the installation and normal system approval path; the launcher does not bypass security restrictions. See [Apple's translocation guidance](https://developer.apple.com/documentation/fileprovider/nsfileprovidererror/code/providertranslocated).

From a development checkout, build native sources with `node scripts/build-desktop.mjs`. Windows builds on Windows; macOS builds a genuine AppKit executable on macOS. Package with `node scripts/package-desktop.mjs --platform win32 --arch x64 --output <new-project-local-directory>` or the corresponding `darwin`/`arm64` or `darwin`/`x64` selection. Build/cache/package output is private local material or a CI artifact, not script Git history. Verify the official pinned archive hash before using a runtime.

Before modifying native application files, quit the whole tray application and verify its processes have stopped. Update checks may run while it is open; update application must refuse a live or unverifiable native/worker lease. An older unmanaged service needs verified identity, idle status and operation locks before an Agent migrates it. A new tray process never silently adopts and kills an old service.

Use isolated synthetic installations for tests. PR checks run automatically and include affected-platform checks for native/build/installation changes; full Stable release validation is maintainer-dispatched. See [the contribution guide](CONTRIBUTING.md#work-locally). Windows verification covers actual EXE/tray behavior; a macOS release must build and run the APP and lifecycle tests on Apple Silicon and Intel. Static bundle checks do not establish macOS runtime acceptance. Developer ID signing/notarization is a separate distribution capability; no workflow should bypass system security or invent a signing identity.

After packaging, run `node scripts/smoke-desktop-package.mjs --package <platform-package-directory>`. It copies only manifest-listed public files into a new private installation, uses its bundled Node, disables the browser, model processing and Git timer, and runs the final native application's bounded-exit self-test. It verifies readiness, no visible windows, released locks and Web port, and unchanged synthetic Data. It never copies existing private configuration or diary data. CI runs this check on Windows x64 and macOS Apple Silicon/Intel after package signing and before archiving.

## Interrupted work and resource ownership

Each summary attempt registers a private task directory before starting the processor. Its scratch and child caches stay in that directory. A fingerprinted, validated summary cache with its successful model receipt is the completion record; a partial temporary file is never a completed result. Diary publication exposes complete validated entries and their consumed-input checkpoint together; unfinished rows never advance that checkpoint. Each Git attempt gets a fresh disposable checkout, so an interrupted Git index does not block the next transfer. A subsequent main transfer inspects actual remote state before publishing. The lightweight uploader confirms its endpoint manifest after an uncertain API acknowledgement before advancing its local queue; losing an acknowledgement never means the remote was unchanged.

Startup collects abandoned attempt scratch in the background without delaying the readable service. It preserves completed summary caches, model receipts, published versions and user data. Cleanup failures are retried at a later startup. Runtime resource ownership uses a Node SQLite exclusive transaction: the operating system releases its file lock when a process exits. The JSON lock file is diagnostic metadata, and stale or malformed metadata or an abandoned legacy recovery guard cannot keep a new owner locked out. A still-live legacy writer remains protected during migration. SQLite lease files are private runtime state and are never uploaded.

Windows puts the tray in a kill-on-close Job Object before launching any children, so model, Git and helper processes inherit containment without a spawn race. Browser and configuration-editor requests are acknowledged by the native owner and explicitly launched outside that job, preserving their independent user-facing lifetime. The native deadline runs on a dedicated background thread, and pipe commands are sent on a separate FIFO thread. macOS has an independent dispatch deadline that terminates the owned worker tree. Platform-native watchdog behavior must be exercised on that platform; Windows tests do not establish macOS runtime acceptance.


## Download-ready macOS checkout (13.5+)

The complete checkout includes the native launcher, pinned runtime archives and
source fingerprints. Verify the selected Release or candidate before use. After
a native source change, follow [the Mac build guide](MAC_RECORDS_V2_HANDOFF.md)
and commit the refreshed launcher/manifest before selecting a release candidate.
The worker refuses a stale App; do not bypass its source guard.

After rebuilding and verifying, the Universal AppKit launcher (arm64 and
x86_64) uses the official Node.js 24.22.2 arm64/x64 archives. Keep the complete
checkout together in a writable directory. The App is not a
standalone App to move separately to `/Applications`. The launcher selects its
own executing architecture, validates the pinned archive and extracted bytes,
and atomically installs only Node and its upstream license beneath
`.local/bundled-node/`. Extraction precedes the three-second Node version probe.
No network download or user compilation occurs. Interrupted staging is never
accepted as a cache; existing cached bytes are rechecked. A corrupt bundle or
linked runtime/cache path fails closed rather than selecting a system Node.
Ask the Agent to inspect such failures; preserve diagnostics before repair.

`runtime/bundle-manifest.json` describes both official archives, licenses and
extracted hashes. `desktop/prebuilt-manifest.json` covers the final native App,
signed resources and normalized source fingerprints, while preserving Windows.
Prepare inputs with `node scripts/prepare-repository-runtime.mjs`, then build
with `node scripts/build-desktop.mjs --arch universal`. Code-sign only after all
App resources are in place. Verify with `node scripts/verify-repository-bundle.mjs
--platform darwin`, `lipo -archs` and `codesign --verify --strict`. Package with
`node scripts/package-desktop.mjs --platform darwin --arch universal --output
<new-project-local-directory>` and run the smoke command on the final package.
Its host-architecture run uses no system Node, real history, model, Git upload
or browser actions; it includes unconfigured opening, cache reuse, corrupt cache
and link rejection, native menu/quit and LaunchServices opening. Static Universal
inspection alone does not establish Intel runtime acceptance. Record actual
architecture coverage; no current Mac/Linux CI success is established. Hosted
CI requires a future explicit authorization rather than this build handoff.

This distribution has no Developer ID signature or Apple notarization. A
quarantined download may require the system's normal Finder Open / Privacy &
Security approval and can remain blocked by organizational policy. Do not disable
Gatekeeper or globally remove quarantine. Local and CI launch evidence does not
establish downloaded-app approval on every user's Mac.
