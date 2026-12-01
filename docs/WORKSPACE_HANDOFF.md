# VibeDays Development Handoff

VibeDays turns genuine coding-agent conversations and explicitly acquired ChatGPT discussions into project diaries. Model-free device collectors upload sanitized new user prompts and completed formal assistant answers to one private GitHub data repository. A configured frontend integrates received records into readable project diaries. This handoff explains ownership and delivery without mixing code, shared records, published diaries and private runtime state.

The paths below are relative to the installation workspace unless a section says otherwise. New installations normally use `VibeDaysScripts` and `VibeDaysData`; an existing binding, including an older directory name, must retain its selected directories. Product branding is VibeDays, while historical repository names, source IDs, and diary facts remain valid.

The installation workspace is not the unrelated code project hosting an Agent chat. First installation follows [location and native choices](INSTALLATION_CHOICES.md): offer actual standard user-folder paths before any clone/tool/configuration writes and use the submitted native-choice answer without another confirmation. Existing installations and additional endpoints reuse their established paths. Role, repository, Linux mode, processor and optional-feature questions also prefer the host's native choice surface.

The versioned source of this document is `docs/WORKSPACE_HANDOFF.md` inside the scripts checkout. The workspace copy is `HANDOFF.md`. From a development checkout, `node scripts/prepare-workspace.mjs --apply` refreshes that copy and the English workspace launcher; `--check` checks them without writing or opening the diary. The generator refuses to overwrite user-edited files. Its ownership hashes are private installation metadata under the workspace's ignored `.local/` directory.

## Workspace layout and repository boundaries

```text
VibeDays/                             Installation workspace, not a third Git repository
  HANDOFF.md                          Generated copy of this English handoff
  open-diary.cmd                      Windows shortcut into the selected scripts checkout
  .agents/                            Local discovery or workspace instructions
  .local/                             Local workspace tools and private state
  .gitignore                          Workspace exclusion rules, including credentials
  VibeDaysScripts/                    Application source Git repository
    .git/
    .local/                           Private profiles, caches, receipts, test artifacts
    ...
  VibeDaysData/                       Shared raw-text and published-diary Git repository
    .git/
    records/<endpoint-id>/
    published/
    user-behavior/
    unattributed/
    features/
    ...
```

The two repositories have independent branches, remotes, working trees, and commit histories. Run Git commands from the intended repository or use `git -C`. Never initialize Git in their parent to make a workspace file appear tracked. A commit or push in the scripts repository does not synchronize diary data, and a diary transfer does not update application code.

The workspace launcher uses the English name `open-diary.cmd`. The scripts checkout also supplies `scripts/open-diary.cmd`, `scripts/open-cursor-diary.cmd`, and `scripts/open-demo.cmd`. Historical aliases inside that checkout remain compatibility entrypoints; current documentation and generated shortcuts use the English names.

## Read these instructions before changing code

Read `AGENTS.md`, `docs/CONTRIBUTING.md`, and `docs/ARCHITECTURE.md` from the scripts checkout first. They contain the maintained development rules. Use `docs/EXTENDING.md` when changing an adapter, optional feature, visual scheme, or processing backend. Then read the relevant owner's README and implementation rather than loading unrelated modules or private history.

| Work | Maintained starting points inside the scripts checkout |
| --- | --- |
| Installation and daily diary use | `docs/AGENT_START.md`, `docs/ONBOARDING.md`, `docs/USAGE.md`, `.agents/skills/vibedays/SKILL.md` |
| Collection, publication, integration, synchronization | `docs/architecture/DATA_FLOW.md` |
| Timeline, dialogs, editing, feature hosting | `docs/architecture/FRONTEND.md`, `docs/FRONTEND_TESTING.md` |
| Native owner, service lifecycle, packaging | `docs/DESKTOP.md`, `docs/MAC_RECORDS_V2_HANDOFF.md` |
| Private configuration and installation notes | `docs/PRIVATE_CONFIGURATION.md` |
| Demonstration corpus and privacy limits | `docs/DEMO.md` |
| Diary retention and migration | `docs/DIARY_STORAGE.md` |
| Existing published work history | `.agents/skills/vibedays-history/SKILL.md` |
| Selected earlier acceptance evidence | `docs/history/README.md` and the owning module's history |

Historical acceptance verifies its tested revision and scope. Inspect current files, saved state, and service ownership before relying on an old result. This handoff does not grant permission to collect history, call a model, synchronize personal material, change credentials, or run hosted CI.

## Application source map

```text
AIdiaryScripts/
  agent.mjs, cli.mjs, history.mjs       Stable public command facades
  app/                                Command routing, setup, server and desktop coordination
    demo/                             Frozen bilingual corpus and isolated demo service
  core/                               Diary rules, organization, publication and synchronization
  agents/<id>/                        A conversation source adapter and its complete support files
  processing/                         Processing configuration, backend discovery and receipts
    backends/<id>/                    One executable processing backend
  features/<id>/                      One optional capability and its complete support files
  visual-schemes/<id>/                 One visual scheme, manifest and demo preview
  web/                                Main timeline interface and generic browser hosts
  shared/                             Small shared contracts, paths, discovery and language helpers
  schemas/                            Shared publication and model output schemas
  desktop/                            Native sources, artwork and prebuilt manifests
  runtime/                            Pinned bundled Node runtimes, licenses and hashes
  VibeDays.exe, VibeDays.app/          Windows launcher; Mac prebuilt awaits v2 rebuild
  scripts/                            Development, launch, build and release tools
  tests/                              Shared synthetic tests and reusable fixtures
  docs/                               Current guides, architecture and selected historical evidence
  .agents/skills/                     Versioned conversation and published-history skills
```

`agent.mjs` is the normal conversational facade. `cli.mjs` exposes lower-level operations. `history.mjs` reads existing published history independently of onboarding, a browser, collection, and model execution. Keep these facades and the skill's `scripts/diary.mjs` discovery path compatible.

`app/commands-agent.mjs` and `app/commands-cli.mjs` route operations. `app/server.mjs` serves the ordinary frontend and allowlisted APIs/assets. Desktop client/controller modules bridge the native owner and service. `app/records-onboarding.mjs` owns production v2 enrollment and central session-result continuation; `app/records-command.mjs` and `records-settings.mjs` configure independent uploaders. The old onboarding internals remain for legacy fixtures/migration and optional-feature continuation, not per-source model enrollment.

`core/workflow.mjs` dispatches v2 work to `core/records/central-workflow.mjs`. The records subsystem owns deterministic collection/privacy/batches, GitHub API transport, exact upload and consumption checkpoints, central incremental integration, migration and main-only retention/history maintenance. `core/source-packet.mjs` publishes derived source facts; `core/integration.mjs` reviews cross-source membership and daily facts. `core/sync.mjs` selects v2 `records/main-sync.mjs`. Existing engine and legacy validators remain useful migration/fixture infrastructure. Preferences and maintained-data modules own stamped settings and human edits.

Each installation supervises three responsibilities: upload, central integration and frontend/local editing. The uploader needs no model or full data checkout; Linux can run it alone. Upload and integration have separate schedules. Any frontend with a configured usable processor may integrate all received endpoints, protected by the shared integration reservation and compare-and-set commits. The repository stores data and does not execute a worker.

The frontend's assembly point is `web/app.js`. Timeline geometry and request coordination live in `web/timeline-model.js` and `web/timeline-store.js`. Other files own panning, reading activity, sidebar navigation, dialogs, edit history, project appearance, visual schemes, and startup intents. `web/extensions.js` hosts optional browser modules through generic contracts. `web/runtime.js` supplies ordinary or demo transport and storage explicitly.

## Sources, processors, features, and visual schemes

| Extension family | Current directories | Meaning |
| --- | --- | --- |
| Conversation sources | `agents/codex/`, `agents/cursor/`, `agents/chatgpt/`, `agents/imported/` | Where genuine records come from and what their evidence covers |
| Processing backends | `processing/backends/codex-cli/`, `openai-api/`, `xai-api/`, `agent-session/` | How the configured model work is actually executed and attested |
| Optional features | `features/todo/`, `milestones/`, `heartbeat/`, `companion/` | Task boards, medals, interaction activity and the companion module |
| Visual schemes | `visual-schemes/classic/`, `visual-schemes/canvas/`, `visual-schemes/sticky-notes/` | Scheme-owned styling, localized names and real demo previews |

The operating Agent, record platform and processor are independent. Use agent-neutral requirements and handoffs, with Codex only as an example or an actual adapter/backend name. Select the real kind/root explicitly for new enrollment and preserve existing bindings; never derive them from the chat or model. Source identity and processor identity are separate. Cursor records processed through Codex CLI remain Cursor records. An imported genuine-export adapter does not imply native collection support. ChatGPT acquisition remains explicit/manual and needs the actual collection tools (for example those in desktop Codex); ordinary startup and timers upload only new material already imported through its private bridge.

Endpoint IDs are `d<32-lowercase-UUID-hex>-<canonical-platform>-<monotonic-slot>`, with device-name_platform_slot labels. Preserve device identity, machine binding, endpoint writer/root, allocated slots and enrollment baseline on retries. New endpoints require a submitted native-choice range: last 7 days, last 30 days or all available records. Import eligible existing messages from that fixed saved start, then continue incrementally, including later messages in existing sessions. Existing endpoints can explicitly widen the scope through `collector import-history` without resetting identity or accepted checkpoints. See [initial history import](INITIAL_HISTORY.md). Do not copy another device's `.local` or create identity from an editable label.

Descriptors are discovered from sibling `index.mjs` files. Keep an extension's implementation, schemas, prompts, styles, assets, tests, documentation, and evidence under its owner. Tests are discovered with their modules; avoid central lists of module names. Discovery does not automatically authorize a new model/backend combination: supported selections and receipt validation still need deliberate contract changes.

Shared workflows must call generic hooks rather than branch on a feature or agent name. Check persisted feature enable settings before loading its execution code or model prompts. A missing saved switch is off; declared initial defaults apply only during initialization. Preserve unknown preferences, stamps, and data when a module is disabled or absent. Descriptor metadata and private-configuration inspection must remain lightweight.

Core capabilities and frontend contributions are allowed, but product-direction review still applies. Explain a concrete user scenario, the resulting behavior, and its complexity or maintenance cost. For frontend PRs, include relevant screenshots and state the languages, widths, interactions, and limitations actually verified. Browser-free behavioral checks have their own evidence boundary.

## Published diary layout and provenance

```text
AIdiaryData/
  README.md
  records/<endpoint-id>/
    metadata.json                     Device/platform/writer and scoped coverage
    head.json                         Exact acknowledged upload-chain head
    batches/YYYY-MM-DD/*.jsonl        Sanitized, bounded raw text and revisions
  published/
    protocol.json                     v2 identity, epoch, capacity and maintenance fence
    consumption/, retention/          Accepted publication/loss proofs and cleanup eligibility
    leases/                           Shared integration reservation
    sources/<sourceId>/               Derived source facts, registry, display and active version
    integrated/                       Reviewed canonical diaries and original sourceEntries
  user-behavior/
    preferences.json                 Shared interface/feature preferences
    preferences/sources/<sourceId>.json
    bubble-edits.json                 Human content corrections and baselines
    manual-records.json               User projects/diaries, names and deletion markers
    project-*.json                    Reviewed associations and appearance
  unattributed/                       Preserved historical material without raw source attribution
  features/<feature-id>/              Declared optional-feature data, including Todo
```

Only an uploader maintains its own registered `records/<endpoint-id>/` paths. The main frontend/integrator maintains `published/`, `user-behavior/`, `unattributed/` and declared feature paths. Main-only capacity/history maintenance is a separate fenced authority, not ordinary permission to overwrite uploaders. Shared path guards enforce these roles; a repository-wide credential is not a GitHub per-directory ACL.

The one-way `migrate-records` operation repairs existing data at the data layer after the owner exits. It preserves current diaries, human decisions and feature data, moves old source/integration publications under `published/`, and records unattributed provenance without inventing original prompts. Rehearse and validate the effective view before applying. Do not recollect old conversations or invoke an obsolete per-source model pipeline. Active pointers, identities, hashes, receipts and consumption/loss proofs remain protocol state.

A diary day starts at **04:00 Beijing time** and ends at 04:00 the following day, excluding the end. Preserve genuine timestamps, coverage, provisional state and actual model/producer claims. Only genuine user prompts and proven completed formal assistant answers enter shared raw records. Exclude reasoning, commentary, tools, injected instructions, attachments and images. Ambiguous/active assistant output stays deferred. Deterministic secret/token filtering favors privacy before UTF-8 truncation at 64 KiB (48 KiB head + 16 KiB tail at the maximum setting); it may mask harmless text and cannot guarantee detection of every secret. Unfiltered history, credentials and private model requests/results stay local. Never invent records, dates or receipts.

Integration reviews project identity and deduplicates supported facts. Diaries retain the existing summary-first, detailed-expansion format and original `sourceEntries` provenance; labels can identify contributing endpoints. Matching names alone do not prove identity. Upload acknowledgement is distinct from consumption: only successful visible diary publication advances consumption. Prepared source facts alone are not new diary bubbles. Readers retain a validated published integration while later work is pending. Today's new sequences/revisions remain incremental; unchanged raw text is not summarized again. A valid archive is not necessarily current or usable integration.

Source labels do not become business project names. Truly different homonyms retain separate identities and use display numbers while their underlying names and user-maintained names remain protected. Only a mixed-source diary adds each detail's proven contributing sources in parentheses; the opening brief stays concise. Older restatements without reliable per-item attribution display an unconfirmed source. Unknown source OS stays unspecified rather than borrowing the reader's host. See [the provenance contract](architecture/INTEGRATION_PROVENANCE.md) and [the reading guide](USAGE.md#reading-and-recovery).

Human-maintained sidecars and feature documents have their own change stamps and deletion markers. Merge them through their owning validators and merge functions. Preserve edits, ordering, tombstones, unknown fields, and source baselines. A newer model publication must not overwrite a human correction. Do not resolve a data conflict by blindly choosing one entire repository side.

Fresh v2 diaries default to `diaryRetention: "latest"`, preserving every current project/date while pruning superseded publication versions. Existing explicit `all` is preserved and may reach a capacity block. This policy is separate from raw retention and Git history. Normal raw cleanup preserves the newest 90 diary dates with records per endpoint and deletes only eligible consumed batches through that endpoint's own uploader; an offline source has no ordinary cleanup substitute, and unconsumed material can exceed 90 dates.

At capacity pressure the main maintenance role reclaims consumed raw first, then may discard the oldest unconsumed raw while recording exact lost ranges/days. A loss is never called consumed. Shards are at most 1 MiB, ordinary new-content commits at most 8 MiB, and the private outbox at most 128 MiB. Main-only history compaction runs on data `main` after 30 days or pressure, retains the complete current tree, and uses an exact remote lease and maintenance fence. It can drop old commits; deleting files/rewriting history does not guarantee immediate GitHub garbage collection. Interrupted fences recover through main-only CAS checks, never through an uploader. Follow [DIARY_STORAGE.md](DIARY_STORAGE.md), not manual version-directory deletion.

## Private state and configuration

The scripts installation's ignored `.local/` contains the main profile, collector/device bindings, queues, source runtimes, receipts, model requests/results, caches, temporary subprocess homes and test/package artifacts. The main profile uses `.local/config.json`; retained legacy profiles can use `.local/profiles/<sourceId>.json`. Collector configuration lives in `.local/records-settings.json` with generated identity/checkpoints under `.local/records/`. A collector-only installation needs neither a main processor nor a data clone. Use returned paths rather than guessing runtime modes.

The workspace can also contain ignored `.local/` tooling state and runtime coordination directories. These are private installation details, not a third repository or a place to publish diary facts. Do not read raw global Codex/Cursor history or credentials for an unrelated code-maintenance task. Global history and login sources remain read-only even when an authorized collector uses them.

The selected source's `user-configuration.json` is the supported combined editing document. From the scripts checkout:

```text
node agent.mjs configuration
node agent.mjs configuration --export
node agent.mjs configuration --check
node agent.mjs configuration --apply
```

The first command inspects effective settings. Export refreshes the private document while preserving notes, unknown fields and pending edits. `settings.records` exposes supported upload knobs; `reference.record_endpoints` is generated read-only identity context. Register endpoints through `collector configure`. Apply only requested supported settings through owner validators, then read back effective values. Saving JSON alone does not apply it. Preserve comparison baselines and report partial application/restart requirements.

`desktop-settings.json` holds the central diary processor, browser and automatic-opening settings, separately from synchronized `user-behavior/preferences.json`. Processor selection/authentication never gates raw collection. GitHub transport can reuse existing Git credentials in memory without an extra sign-in; secrets never enter argv, logs or configuration exports. If credentials are unavailable, explain the owning app/prompt and let the user enter them there. `.local/INSTALLATION.md` is a private handoff note, not configuration or authorization.

## Language and presentation rules

English is the default for generated product descriptions, diagnostics, setup examples, and current launcher names. The interface supports `auto`, `en`, and `zh`. Automatic Chinese selection requires a Chinese primary system language and confirmed support from a known installed Chinese font; explicit Chinese selection also falls back to English when font support is unconfirmed. Preserve the saved preference so a capable device can use it.

Demo pages are independent presentations: their interface and frozen sample content start in English even when the browser reports Chinese. Only an explicit `?lang=zh` request with Chinese font support selects the Chinese variant. Personal diary language preferences and conversation language must not silently change the demonstration's default.

The page's Today value, initial date window, rollover, and status timestamps use the browser's local timezone. The local display-day boundary remains 04:00 wall time and follows daylight-saving transitions. Published archive date strings, source timezone metadata, and anchors retain their existing meaning; this display policy does not migrate or regroup historical diaries. Demo date navigation remains anchored to the frozen sample day.

`shared/i18n.js` owns interface strings, locale resolution, and the browser's bounded local-font probe. `shared/system-language.mjs` supplies conservative installed-font evidence for CLI and desktop coordination. Unknown font families default to English. This check does not download fonts or translate stored diary content.

Conversation replies and source content follow their own language evidence. Preserve each original session's language, project identity, summaries, and quoted source facts. An English interface does not turn historical Chinese, Japanese, Spanish, or other diary content into English. Changing UI preference must not regenerate source diaries.

The Windows native launcher starts in English and accepts a font-aware locale event from its worker. Current macOS native source still selects its initial language from the system before that worker event. Distinguish this source behavior from artifact freshness and actual Mac execution; neither a Windows build nor shared JavaScript alone establishes a change to native early-startup localization.

Visual schemes own surface styles and previews, not alternate business logic or changed geometry. Preserve shared content, controls, typography contracts, positions, dimensions, and timeline markers unless the requested change explicitly includes them. Keep optional-feature presentation inside its module and use the shared host and presentation tokens.

## Daily commands and their scope

Run the examples below from `AIdiaryScripts/`, substituting the bundled Windows `runtime/node.exe` for `node` when needed. Use the actual source ID when selecting one explicitly.

| Command | Scope |
| --- | --- |
| `node history.mjs --json` | Read existing local published history without collection, a model, synchronization, or a browser |
| `node agent.mjs menu` | Inspect the current installed-action menu |
| `node agent.mjs status` | Inspect action, transfer, and integration state |
| `node agent.mjs settings` | Read supported effective preferences |
| `node agent.mjs start --kind <actual-kind> --plan` | Inspect the saved startup scope before executing it |
| `node agent.mjs open` | Open/reuse the ordinary desktop/service path and configured browser; configured automatic processing may run |
| `node agent.mjs open --no-open` | Start/reuse the service without launching a browser; eligible independent service timers still apply |
| `node agent.mjs push` | Upload this device's registered new sanitized raw text without a model |
| `node agent.mjs refresh` | Attempt local model-free upload, pull, integrate new received records/project identity, publish diaries and push diaries/user actions |
| `node agent.mjs sync` | Transfer already-published material and supported shared data without collection or model processing |
| `node agent.mjs sync --pull-only` | Download published material without uploading a new source publication |
| `node agent.mjs demo --no-open` | Start the isolated local demo and return its address without personal diary setup |
| `node agent.mjs collector configure/status/once/watch` | Configure/inspect/run the model-free uploader; watch shares the device lease with the tray |
| `node agent.mjs setup inspect/create/join/status/resume/result` | Configure the main frontend, validate real incremental integration and continue exact central session requests |
| `node agent.mjs migrate-records --apply` | Apply a rehearsed one-way v2 data migration after the app stops |
| `node agent.mjs maintain-records` | Run main-only retention/capacity/history maintenance with its scoped authority |

Menu actions 1–7 retain their routing: open, read, push, full synchronization, status, settings, and published-data synchronization. Optional-feature actions precede installed-agent conversation actions, followed by management actions. Use the returned dynamic numbers rather than storing a later menu number. Unknown commands fail; they must never fall through to a model refresh.

An ordinary browser startup can return a one-use frontend handoff immediately; this is not completed synchronization or rendering. The sync button attempts local raw upload before pulling, incrementally integrates received data and project identity, publishes each diary, then completes outgoing diary/user-action transfer. Other received records can proceed after an endpoint upload fails, but the overall operation remains pending. Real branch/writer or same-human-field conflicts preserve both versions and direct the user to an Agent. Push completion checks raw upload evidence; refresh additionally needs usable publication and completed transfer. Central `agent-session` requests can name endpoints without independent profiles; import the exact private request/result through `setup result` and resume, preserving the real producer/model.

## Service lifecycle and native artifacts

On Windows and macOS the tray/menu-bar app is the ordinary installation-level owner; changing profiles does not start another owner. The configured browser is the main interface, and closing it leaves the owner running. Upload defaults to hourly and is configurable without a model. Eligible main integration retains opening/hourly policies and checks remote increments, independently of the default five-minute model-free data-transfer timer. Linux can run `collector watch` alone; no extra daemon is installed. ChatGPT acquisition remains manual.

Tray Pause cancels upload, models, network transfers and declared feature background tasks while local reading/editing stays usable. It lasts for the current session; Resume or reopening restores eligible scheduling. Quit stops all owned work. Companion speech is triggered at most once per round by actual new/changed diaries for today; plain raw upload, no-op transfer and historical backfill do not trigger it.

Before rebuilding or replacing an active native executable, identify the actual owner and wait for current work and writes to finish. Use the documented lifecycle and update guard. Never cancel a running diary publication merely to make a code checkout convenient. Restarting the owner can change loaded code and settings; a saved file or changed commit alone does not prove a running service applied them.

Quit stops dispatch and cancels owned work under the documented two-second native deadline. Recovery preserves validated completed artifacts and replans unfinished work against current inputs. Locks are ownership records; do not delete them because a process appears slow. Verify process identity and the public recovery rules.

The Windows EXE, macOS app, bundled Node runtimes, licenses, and manifests are versioned delivery inputs. `scripts/verify-repository-bundle.mjs` checks source fingerprints and artifact hashes. Build native code on its target operating system and refresh manifests only from a real build or verified artifact import. Do not change a manifest to label an old binary as newly compiled.

The real Darwin worker checks native source and App fingerprints before private launch configuration or service work; a mismatch emits `DESKTOP_NATIVE_BUILD_REQUIRED` and exits. Build changed native sources and verify the resulting App through [the Mac build guide](MAC_RECORDS_V2_HANDOFF.md). Hash verification alone does not establish signing or native execution.

## Local tests without personal data

Use a development checkout, Node.js 24+, and Git. The application and browser-free framework do not require an npm package installation. npm scripts are optional conveniences. Runtime distributions omit development tests and tools.

```text
node scripts/test.mjs --list
node scripts/check-boundaries.mjs
node scripts/test-frontend.mjs --list
node scripts/test-frontend.mjs --test-concurrency=4
node scripts/test-frontend.mjs --filter=frontend-framework --test-reporter=spec
node --test tests/<affected-check>.test.mjs
node scripts/test.mjs --test-concurrency=4
```

The shared runner discovers co-located adapter, backend, feature, and visual-scheme tests. Run relevant focused checks, then the project entrypoint for runtime changes. Meaningful checks cover behavior and failure boundaries, not copies of implementation details. Reversible prose-only changes need documentation/path checks rather than another model or live-data workflow.

`scripts/test-frontend.mjs` runs real application and feature code in Node with deterministic DOM, transport, storage, clock, geometry, and fault fixtures. It needs no browser, computer-use tool, display server, or native build. The strict fixture loads the checked-in HTML without repairing its tags or parent structure, so markup drift can fail a test. See `docs/FRONTEND_TESTING.md` for driver APIs and examples.

Logical DOM/ARIA output and injected geometry verify behavior; they do not prove CSS pixels, actual font glyph rendering, native event propagation, browser module loading, or browser compatibility. Keep those claims separate from browser-free tests. Some integration checks start temporary loopback HTTP servers; a sandbox may require normal permission for those fixtures even though no external service is contacted.

Use synthetic fixtures and temporary project-local directories. Do not collect personal history, call the real configured model, synchronize a real diary, or upload fixtures to obtain a passing test. Keep logs and generated packages under ignored `.local/`. The boundary checker is an ownership aid; calculated paths and enable gates still need review.

For Windows packaging, use a unique output directory:

```text
node scripts/verify-repository-bundle.mjs --platform win32
node scripts/package-desktop.mjs --platform win32 --arch x64 --output .local/distributions/<unique-name>
node scripts/smoke-desktop-package.mjs --package .local/distributions/<unique-name>
```

For a Mac native change, follow `docs/DESKTOP.md` and [MAC_RECORDS_V2_HANDOFF.md](MAC_RECORDS_V2_HANDOFF.md), then build/verify on macOS. Keep platform evidence explicit. A Windows package smoke cannot establish a Mac launch or an actual Linux test run.

## Demonstration and privacy boundaries

The local demo branches before personal configuration. Each page receives its own disposable session and storage, uses the ordinary business logic through injected facilities, and resets independently. Demo startup does not collect history, call a model, synchronize Git, or read a real personal diary.

Preserve both frozen language variants and their varied project/activity shape. Only the reviewed, sanitized selection of this project's development summaries and its English translation are authorized real-content exceptions. Other project content, source identities, activity statistics, waves, medals, and Todos are simulated. Do not expand the real-content selection during routine maintenance. Feature seeds and demo initializers stay inside their owning modules. Public screenshots come from this corpus.

## Review, commits, and pushes

1. Inspect both working trees and current remotes. Preserve unrelated local work and identify which changes the user authorized for delivery.
2. Implement the change in its owning layer. Preserve stable facades, installation bindings, identities, public formats, and model/evidence scope.
3. Run the relevant local checks and review the exact final diff. For an independent no-memory audit, start a fresh reviewer without inherited chat/memory and supply the task, checkout, constraints, and verification evidence explicitly.
4. Fix actionable audit findings and run the checks affected by those fixes. When two audit rounds are requested, run the second fresh audit after the first round's fixes.
5. Stage only intended code or scoped data changes. Validate shared sanitized raw batches/publications through their owning workflows; never stage unfiltered source history, private runtime, fixtures, credentials or video production because a broad path included them.
6. Commit each repository separately. If data moved remotely, fetch and reconcile using normal Git history and the owning stamped-data merge rules. Preserve newer remote source publications; validate structural integrity and current integration binding separately.
7. Push normally, fetch/read back the remote branch and verify delivered commits. Ordinary uploads/sync never force-push or reset away unbacked work. The separately approved main-only data-history compactor is the sole scoped exception and must use its exact remote lease/fence. Inspect both final working trees; ongoing service writes are not automatically committed.

The workspace root is outside both Git repositories. Keep its generated handoff and launcher reproducible from the scripts checkout, and check their generated copies after changing the versioned source. Keep unrelated media and private production material outside the scripts and diary repositories.

PR checks run automatically when a PR is opened or updated, with affected-platform checks for native/build/installation changes. Full Stable release validation and publication require maintainer dispatch for a fixed candidate SHA and version. Keep temporary artifacts to seven days and within the account allowance; use standard runners and retain a zero paid budget. See [CONTRIBUTING.md](CONTRIBUTING.md#pull-requests-and-ci). Hosted CI is separate from personal account/provider acceptance.

## Verification and release evidence

Use the selected Release or workflow's exact commit, job results, package manifest and checksums as evidence. State the tested operating system/architecture and distinguish synthetic tests, package installation, native readiness/quit, rendered interface checks, real source collection, actual model execution and accepted GitHub synchronization. A passing local suite does not establish every boundary.

A release candidate includes matching source, native launchers, official runtimes, licenses and fingerprints. Verify the repository-provided files and final installation packages on each supported platform before publishing. A failed or incomplete matrix must not advance `stable`. Rebuild and commit changed native files before fixing the final candidate; retain immutable version tags and promote only the tested commit.

Private installation/provider/data acceptance belongs in the ignored installation handoff and private evidence. Do not put personal paths, endpoint inventories, activity totals, data commit IDs, raw conversations or credentials in public documentation. The shared software Release contains only synthetic evidence and public delivery files.

## A practical first maintenance session

Start in the workspace and identify the scripts/data checkouts without creating configuration. Read the maintained instructions and this directory map. Inspect Git status in each repository, then read only the module and tests related to the requested change. Use `setup inspect` only when the task concerns installation truth, and use `history.mjs` only when published work history is actually needed.

For an Agent without a browser, begin with `scripts/test-frontend.mjs --list`, a focused deterministic scenario, and the corresponding API/module checks. For native changes, inspect owner state and artifact provenance before compiling. For a data task, retain writer identity and use public publishers/synchronizers; a normal code-maintenance request supplies no new history/model authorization.

Finish with the implemented behavior, actual test/audit results, separate repository commit and push status, and any material remaining limits. Distinguish a code push, a running service reload, a rendered page, and a completed diary synchronization: each has its own evidence.
