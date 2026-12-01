# Private configuration and installation handoff

First installation chooses a separate container through the Agent’s native choice dialog before any clone/tool/configuration writes; see [installation and choices](INSTALLATION_CHOICES.md). The submitted selection is sufficient authorization for that location. Existing installations and later endpoint enrollment reuse their recorded paths. Store the confirmed container/scripts path and choice outcomes in `.local/INSTALLATION.md`; this does not make prose an executable setting.

The selected main profile's `user-configuration.json` is the unified, private editing document. It brings model-free collector settings, central desktop processing, synchronized preferences, installed modules' private options, path references and field explanations together. Use the [VibeDays skill](../.agents/skills/vibedays/SKILL.md) to inspect, edit, check and apply it. An installation handoff note remains useful for unresolved work, but changing Markdown does not change runtime settings.

The document stays under the selected source's ignored private runtime directory. It is not a diary publication, a credential store or an instruction to execute arbitrary text. Configuration commands do not collect conversations, run a model, synchronize the diary, launch a browser or restart the service.

Initial history has its own public workflow: new endpoints require a submitted 7-day, 30-day or all-available choice; already enrolled endpoints use `collector import-history`. Generated endpoint references remain read-only, and the unified document is not a baseline editor. See [initial history import](INITIAL_HISTORY.md).

## Inspect, edit, check and apply

Run from the installed scripts directory, substituting its bundled Node executable where appropriate. Use `--source <actual-source-id>` when choosing a source explicitly; preserve that source throughout the operation.

```text
node agent.mjs configuration
node agent.mjs configuration --export
node agent.mjs configuration --check
node agent.mjs configuration --apply
```

1. `configuration` reads current effective settings and the installed field catalogue without writing a document. On an unfamiliar or unconfigured installation, first use `setup inspect` as described in [AGENT_START.md](AGENT_START.md).
2. `--export` creates or refreshes `<runtimeRoot>/user-configuration.json`. The tray's **Open configuration file** opens this document. Export preserves pending edits, personal notes and unknown fields rather than replacing the file with a fixed template.
3. Edit the intended fields under `settings`, using `catalog` for current owners, descriptions, defaults, accepted values and application timing. Keep `source`, `reference` and `_baseline` as generated context. Do not replace the whole document with a short example or an older saved copy.
4. `--check` validates the entire proposed change and compares it with current saved values. It writes no settings. Resolve validation or concurrent-edit conflicts before applying.
5. `--apply` writes only changes relative to the exported baseline, through each owner's existing validators and persistence rules. Inspect `state`, `applied`, `steps`, `changed_keys` and `restart_required`, then read `configuration` again to verify effective values.

Opening the text editor or saving JSON is not an apply operation. A valid check is not evidence that settings were written. Apply can span several owning stores: if a later step fails, `state: "incomplete"` reports what finished and retains the document for correction/retry. Do not claim every store changed atomically or rerun a model to repair configuration.

For check/apply, an optional `--file <path>` selects another ordinary JSON document inside this installation's `.local/` directory. Use the returned path and the command's validation; links and paths outside that private scope are rejected. Never use a tracked repository document, publication packet or credentials file as a working configuration document.

## What belongs in the unified document?

The catalogue comes from the running version and installed descriptors. This table explains ownership; it is not a complete hardcoded field list.

| Area | What the document can contain | Effect and owner |
| --- | --- | --- |
| `settings.records` | Enabled state, upload interval, bounded message/shard/upload/outbox sizes and supported destination fields | Installation-local model-free collection. Register endpoint identities separately with `collector configure`; changes require the returned safe restart. |
| `settings.desktop.processing` | Central diary backend, supported model and reasoning; a supported session mode can also declare speed | Existing diary-processing validation applies. `null` explicitly clears the default AI while uploads remain independent. Processing stays local and applies on the next app start. |
| `settings.desktop.autoSyncOnOpen` | Whether eligible opening/reloading may hand a full refresh to the frontend | Local policy. Enabling it does not create a processor, change the source or verify authentication. |
| `settings.desktop.browser` | A supported opening-browser ID | Local choice; applies to the next opening request without changing the OS default. |
| `settings.preferences` | Interface language, bare-skill behavior, published-diary retention, service port, background synchronization interval and installed Agent/feature preferences | Existing public validators determine values and scope. Raw-record retention is a separate protocol policy. Shared/source preferences retain data-repository ownership and change stamps. |
| Optional-feature enable settings | Installed modules' declared switches under `settings.preferences` | Explicit saved choices govern later use. Apply itself runs neither feature initialization nor a model; the module guide explains its next workflow. |
| `settings.features.<module-id>` | Private module options, such as separate chat model/effort, executable/login-directory references and bounded resource settings | The module owns defaults, metadata, validation and private storage. Read its returned documentation. Disabled modules may expose lightweight configuration without loading execution code or prompts. |
| `reference` | Installation paths, selected data checkout, profile/runtime paths, collection endpoint, history binding and authentication-file locations | Read-only context generated from the actual installation, rather than a second source of truth. |
| `reference.record_endpoints` | Generated device/platform/slot IDs, writers, record roots, enrollment baselines and labels | Read-only identity registry. Copying or editing this reference cannot allocate, replace or transfer an endpoint. |
| `catalog` | Field explanations, owners, scopes, defaults, supported values and application timing | Generated metadata. New installed modules can contribute options without a central module-name list. |
| `_baseline` and `source` | Exported comparison state and source binding | Command-managed context for detecting stale edits or another source's document; neither permission nor current-completion evidence. |

Diary processing and module chat processing are independent. An installed chat companion's private options select its own supported model and effort without rewriting diary `processing`. Read the module documentation returned in the catalogue for supported combinations, isolation, path options and new-request behavior. An editable model string does not establish arbitrary model support or authorize a substitute. Module configuration problems appear under `modules.errors`; keep the affected module's error explicit rather than assuming a missing option was applied or changing unrelated diary choices.

Paths have different roles. Module-declared executable or read-only login-directory references may be editable when their validator allows it. Main profile/writer identity, `dataRemote`, selected data directory, endpoint writer/root and enrollment baseline are binding facts. Editing a generic reference cannot rebind them: use `collector configure`, the original setup/recovery or an explicitly supported migration. Endpoint IDs are generated from the persisted device UUID, platform and slot; never derive them from an editable display name. The fixed diary-day boundary and loopback service contract are not ordinary preferences.

## Where applied values live

Paths below are relative to the installed scripts directory unless stated otherwise. The unified document coordinates these owners; it does not relocate them.

| Information | Owning source | Existing public interface |
| --- | --- | --- |
| Main frontend binding, data directory and processor profile | `.local/config.json`; preserved legacy profiles may also remain in `.local/profiles/` | `setup inspect`, then `setup create/join/resume` for main enrollment/recovery |
| Collector settings and registered local endpoints | `.local/records-settings.json`; generated device identity under `.local/records/` | `collector configure/status/once/watch`; no model or data clone required |
| Interrupted setup, enrollment choices, completed stages and pending requests | `.local/onboarding/state.json` and private main/central runtime | `setup status`, `setup result --request <exact-path>`, `setup resume` |
| Default diary AI, opening refresh and browser | `<runtimeRoot>/desktop-settings.json` | `processing`, `processing --set`, `processing --clear`; browser may use `settings --set` separately |
| Shared interface/skill/feature preferences | `user-behavior/preferences.json` in the selected adjacent v2 data checkout | `settings`, `skill-behavior`, module commands and unified configuration apply |
| Source-specific service preferences | `user-behavior/preferences/sources/<source-id>.json` in that checkout | `settings --source <id>` and its supported fields |
| Module-private defaults/options | The private path returned by its `privateConfiguration` descriptor | The module hook invoked by unified configuration apply |
| Model authentication | The selected backend's credential mechanism | Its `processing/backends/<id>/README.md`; the document contains references, never credential contents |
| Agent-readable continuation notes | `.local/INSTALLATION.md` | Maintained prose, not runtime configuration |

`runtimeRoot` can retain a profile-specific legacy location; new main installations use `.local/`. Use returned paths rather than the current chat's directory. The ordinary v2 tray/service owner and collector lease are installation-wide, so selecting another profile does not create another tray or uploader. `processing` still returns effective desktop settings and `readiness.settingsFile` for focused recovery. Upload-only installations use `collector configure` directly; a main profile or model is not a prerequisite.

New installations normally select adjacent `VibeDaysData/`; legacy profiles without `dataDirectory` remain bound to `AIdiaryData/`. Public preferences travel through ordinary published-data sync. Diary processors, module-private options and device paths stay local; apply does not itself upload preferences.

For [xAI](../processing/backends/xai-api/README.md), the processor checks its own `XAI_API_KEY` environment, then the selected runtime's `xai-key.txt` or already configured private key-file path. A terminal-only variable may not reach a separately started tray. Keep key contents out of editing documents, Markdown, exports, chat and Git; a credential path reference is sufficient. Sanitized raw user/final-answer text is uploaded to the private data repository, and central integration sends required new material to its selected processor. Credentials, unsanitized caches and model runtime remain local. See [PRIVACY.md](../PRIVACY.md).

For [Luna through an API key](../processing/backends/openai-api/README.md), `processing --api-init` prepares a separate Git-ignored file for the URL and key. `processing --api-test` verifies a synthetic response before diary work. The unified settings edit only the backend/model selection and never import or export the private URL or key.

The collector's default `intervalMs` is `3600000` (one hour). Supported size knobs can tighten the 64 KiB message, 1 MiB shard, 8 MiB upload and 128 MiB private outbox ceilings; their validators enforce compatible bounds. Normal endpoint cleanup preserves its newest 90 recorded diary dates and removes only eligible consumed material. Main-only pressure/history maintenance has separate protocol authority, records explicit losses and uses a fenced remote lease. A published-diary retention preference cannot change that policy. Read [DIARY_STORAGE.md](DIARY_STORAGE.md) before a storage-policy change.

Tray Pause/Resume is a session-only total background control, not a persisted edit to this document. While paused, model work, uploads and network transfers stop but local reading/editing remains usable. Reopening restores normal scheduling; an explicit persisted collector `paused` setting in its owning file is separate. Quit stops all owned tasks, including the uploader. Windows/macOS pure upload also runs under this owner; no external watcher is supported. Linux offers finite skill upload or user-run nohup; the Agent prepares commands but does not launch it. Its watcher has a device lease and stops with its process/signal. Per-endpoint bounded logs and PID/start evidence are installation-local under `.local/records/endpoints/<endpoint-id>/logs/`; collector status returns exact paths.

## Incremental updates and concurrent edits

- Refresh uses installed descriptors and actual settings. It adds newly available fields/metadata while preserving explicit values, including `false`, `null` and zero, pending edits, notes and unknown content. An update does not authorize enabling a feature or choosing an AI.
- Factory defaults, setup-only `initialDefault` and current saved values are distinct. Missing enable flags still mean off. Initialization defaults apply only in the documented setup stage and do not periodically override choices.
- Apply compares the exported baseline, the edited value and the current owning store. Unchanged exported fields do not overwrite newer choices from another command or synchronized device. If both the document and store changed a field differently, resolve that conflict explicitly.
- Unknown or absent modules' configuration remains in the document but is not executed. Preserve unknown module preferences and version stamps in their original stores. Removing a module does not mean deleting its choices or conversations.
- An unsupported future schema is preserved and rejected for writing. Use a compatible version or a deliberate migration; do not downgrade/rebuild it from an old template.
- Follow each result's restart requirement. Browser changes affect the next opening; diary processing and service-startup settings require the next safe restart. Some module settings affect new requests only. Existing work and immutable saved replies keep their original identity.

## Maintain `.local/INSTALLATION.md`

Use this short note for facts the generated document cannot express: a pending account action, interrupted setup/feature initialization, verification limits, a discovery-link issue and the next continuation command. Link to the returned unified-document path instead of duplicating a large settings table that can become stale.

Update it after setup begins making changes, confirmed configuration changes or resumable recovery. Read-only inspection, ordinary opening and status queries need not write it. Preserve user-written notes, replace resolved blockers and keep only safe diagnostic excerpts. It stays in ignored `.local/`, outside the diary checkout, source Git and release candidates.

```markdown
# This VibeDays installation — private handoff

Observed at: <actual date/time and timezone>
This note is not configuration, consent or current-status proof.

- Unified configuration document: <returned source-specific absolute path>
- Installation/update channel and discovery: <verified fact or unresolved action>
- Selected source/setup state: <actual ID/kind and observed stage>
- Coverage/verification limits: <model/upload/integration/HTTP/browser separately>
- Pending requirement: <only unresolved user/account/export/feature action>
- Next public command: <same source, request path and confirmed choices>
- Restart requirement/running version: <verified fact or unknown>
```

Recheck actual configuration/status before trusting a note. A former `ready`, saved model or upload revision does not prove a new action completed; prose cannot authorize another history range, model or destination.

## Recover without resetting the user

| Symptom | Next useful action |
| --- | --- |
| No setup or ambiguous source | Start with `setup inspect` and the real endpoint. Resolve the original directory/source before writing. |
| Invalid document | Preserve it, read the field/schema error and use `--check`; do not replace it with a template or erase unknown fields. |
| Stale export conflict | Read current `configuration`, compare the field and resolve the intended value. Do not force an older baseline. |
| Apply reports `incomplete` | Inspect completed steps and the remaining error, correct that requirement and retry the same document. Do not infer rollback or repeat model work. |
| Broken module-private options | Follow that module's validator/guide. Keep unrelated diary settings and disabled modules' data intact. |
| `configured_empty` within the saved scope | Preserve its checkpoint. If the user requests earlier records, choose 7 days / 30 days / all through the native selector and use `collector import-history`; do not hand-edit baselines or invent examples. |
| `awaiting_agent_result` | Keep the request and selected real session model, import a matching result, then resume the same source/stage. |
| Missing login/network/export | Resolve the actual requirement and reuse choices/successful stages. Never substitute a model or another writer's runtime. |
| Live service, update refused or missing bound checkout | Use the skill's verified quit/restart/update or original-binding recovery. Preserve work/data; do not delete live locks or initialize an empty alternative. |

Source-specific instructions belong in `agents/<id>/`, optional-feature instructions in `features/<id>/`. The common document discovers those contracts rather than carrying a parallel implementation.
