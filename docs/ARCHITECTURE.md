# VibeDays architecture

[中文版架构、两张 SVG 与维护规范](ARCHITECTURE.zh-CN.md)

VibeDays separates deterministic conversation upload from model-powered diary integration. Every device can host a model-free uploader, a central integrator and the existing Web frontend under one tray owner. Collector-only Linux devices use the same public CLI and need no data clone or model. One private GitHub repository stores shared data; it performs no processing.

Read [CONTRIBUTING.md](CONTRIBUTING.md) first. [Data flow](architecture/DATA_FLOW.md) describes upload, publication and human decisions; [DIARY_STORAGE.md](DIARY_STORAGE.md) defines migration/retention; [DESKTOP.md](DESKTOP.md) owns supervision and cancellation; [EXTENDING.md](EXTENDING.md) defines discovered contracts. Frontend and demo maintenance follow [FRONTEND.md](architecture/FRONTEND.md) and [DEMO.md](DEMO.md).

## Directory map

```text
VibeDaysScripts/
  agent.mjs, cli.mjs, history.mjs       Stable public facades
  app/                                 Commands, setup, configuration, HTTP/tray coordination
  core/records/                        Model-free upload, raw validation, central integration,
                                       API synchronization, migration and main-only maintenance
  core/                                Diary semantics, publication, identity and human sidecars
  agents/<id>/                         Native/export record parsing, evidence and tests
  processing/backends/<id>/            Executable central model backends and receipt validation
  features/<id>/                       Optional business code, browser resources and declared data
  visual-schemes/<id>/                 Styles, localized names and real demo previews
  web/                                 Existing timeline and interaction logic
  shared/, schemas/                    Small helpers and shared contracts
  desktop/, runtime/                   Native owner sources and platform resources
  .agents/skills/                      Public conversation and read-only history skills
  .local/                              Ignored configuration, queues, caches and credentials
```

The scripts and data repositories remain adjacent and independent. Existing AIdiaryScripts/AIdiaryData paths are retained; new installations use VibeDaysScripts/VibeDaysData. Do not create a third repository in their parent. Collector-only installations may have no data checkout; the main reader/frontend uses the selected local data cache. Installation-local state is not shared extension data.

The v2 data root contains `records/<endpoint>/`, `published/`, `user-behavior/`, `unattributed/` and declared feature directories. The full layout and write scopes are in [data ownership](architecture/DATA_FLOW.md#installation-and-data-ownership).

## Calls and responsibilities

```text
collector configure/status/once/watch/import-history
  -> app/records-command + records-settings
  -> core/records/collector
       -> agents/<id>.collectRecords      local human prompts + proven formal answers
       -> privacy + batches + GitHub API  sanitize, bound, queue, confirm owned endpoint

refresh / heading sync / eligible automatic refresh
  -> core/records/central-workflow
       -> main-sync                        fetch a fixed validated remote input
       -> central-integration              new sequences/revisions -> source facts
       -> core/integration                 project review + integrated diary publication
       -> declared feature hooks           enabled feature work
       -> main-sync                        upload published diaries and user actions

web -> app/server -> published readers + existing human-edit APIs
history.mjs -> read-only published history
```

The uploader has no model dependency at execution time and never calls source packet/model helpers. Source-specific `recordsConfig` and `collectRecords` hooks keep native parsing in its adapter. Shared privacy/size policy applies at the upload boundary. Stable native message keys, revisions, sequence chains and separate upload/consumption receipts make retries idempotent.

First enrollment requires the submitted 7-day, 30-day or all-available history choice and saves its absolute start. An existing endpoint can widen its effective start with `collector import-history` while preserving its original identity, baseline, accepted chain and queue. Saved intent is separate from scan progress and accepted uploads; see [initial history import](INITIAL_HISTORY.md).

The central process owns model configuration and actual receipts. It processes new raw material, merges projects with current identity constraints, preserves human overlays and advances consumption only after the matching integrated publication is visible. Today's partial day remains incremental. Programmatic display provenance can include the endpoint abbreviation without changing bubble structure or interaction.

`app/` assembles user commands, configuration, service scope and tray supervision. `core/` owns diary days, facts, identity, publication, retained human decisions and transfer validation. `agents/` owns native evidence. `processing/` owns execution configuration and authentic receipts; choosing a model never changes source identity. `features/` owns optional business behavior. `web/` retains the existing timeline, controls and edit interactions. `shared/` does not collect records, run models or own application state.

## Extension contracts

[shared/discovery.mjs](../shared/discovery.mjs) discovers trusted sibling descriptors with unique IDs, `contractVersion: 1` and nonconflicting aliases. User diary content/model output cannot install modules. No central module or test list is needed when an extension uses existing contracts.

Agent descriptors implement `recordsConfig(config, {endpoint, originalRuntime})` when native paths require translation and `collectRecords(config, context)` for model-free raw collection. Context includes the baseline, progress/cancellation and shared text transform; return messages plus precise coverage/deferred evidence. Framework-specific parsing, formal-state rules and export acquisition remain under the adapter.

Features declare settings, commands, routes/assets, user-data ownership, model hooks and browser lifecycle in their directory. Mark model/network background HTTP work with `backgroundWork: true` so Pause and Quit can cancel it; ordinary local edits do not need that flag. Publication and transfer observers have different semantics. Companion automatic speech is keyed to newly published diaries for today, rather than any successful transfer.

Keep descriptor metadata lightweight. Missing feature switches mean off, and hosts check the persisted switch before importing execution/model prompts. Disabled or absent modules retain saved data, stamps and unknown preferences. Validation and maintenance reads can remain available without executing feature work. See [EXTENDING.md](EXTENDING.md) for signatures and compatibility checks.

## Runtime boundaries

The native tray/menu-bar application supervises uploader, integrator, transfers and declared feature work, including pure upload installations without a main profile. Windows/macOS executes upload/integration only in that owner’s cancellation scope and rejects standalone watch. Linux offers finite skill upload or user-started nohup; the configuring Agent never launches a persistent process. Endpoint-local bounded logs record safe states/counts/error codes with PID/start evidence. Pause cancels active background work and suspends new dispatch; Resume allows it. Closing the browser leaves the owner alive. Quit stops dispatch immediately and enforces one native two-second total deadline. Linux's collector watch and the tray share a device lease, preventing two uploaders from owning the same queue. Restart revalidates complete artifacts and replans unfinished work.

Default opening preserves the configured browser and stable start-plan/frontend handoff. A browser launch, handoff, rendered page, local publication and completed synchronization are separate evidence states. Automatic integration requires an explicitly configured autonomous processor; deterministic upload and published-data transfer are independent.

The demo branches before personal configuration and uses isolated session transport/storage with the same validators and business logic. It reads no personal history, calls no model and synchronizes no Git data. Preserve the frozen bilingual corpus and per-page reset.

Root commands, wrappers, discovery paths, human sidecar semantics and saved source/writer claims are contracts. V2 is an explicit one-way data repair, not a promise to keep the obsolete per-endpoint LLM pipeline running. Legacy validators remain for migration and isolated fixtures. Runtime distributions exclude private state, tests, fixtures and historical evidence.

## Verify the affected boundary

Use `node scripts/test.mjs --list`, the relevant discovered module tests and `node scripts/check-boundaries.mjs`, then the project test entrypoint. The static boundary check cannot replace review of computed paths, generic enable/cancellation gates or business-name branches.

Test formal-answer deferral, deterministic privacy/truncation, bounded queues/shards, accepted-head recovery, frozen-input incremental integration, human decisions, concurrent writes, exact cleanup proofs, capacity loss disclosure, history leases, lifecycle cancellation and demo isolation. Distinguish synthetic, native-device, actual-model, GitHub and browser evidence. PR checks run automatically, with affected-platform checks where needed; complete Stable release validation is maintainer-dispatched. Follow [the contribution policy](CONTRIBUTING.md).
