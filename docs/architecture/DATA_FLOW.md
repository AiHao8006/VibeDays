# Data flow and ownership

## Installation and data ownership

VibeDays uses an independent scripts repository and one private data repository. Existing AIdiaryScripts/AIdiaryData paths remain bound; new installations use VibeDaysScripts/VibeDaysData. Installation-local `.local/` holds configuration, identities, queues, temporary databases, processing requests/results/receipts and credentials. A collector-only device needs no data clone. The central application maintains a validated local data cache for its readers and frontend.

| Repository path | Writer and meaning |
| --- | --- |
| `records/<endpoint-id>/metadata.json`, `head.json`, `batches/<day>/<batch>.jsonl` | Only that registered device uploader: endpoint identity, acknowledged sequence/hash head and sanitized raw text batches. |
| `published/sources/`, `published/integrated/` | Central process: derived source facts, reviewed project identity, integrated diaries and active publication metadata. |
| `published/protocol.json`, `published/consumption/`, `published/retention/` | Central process: layout/maintenance epoch, real consumption receipts, exact cleanup eligibility and explicit disposal/chain proofs. |
| `published/bubble-edits.json`, `published/manual-records.json` | Frontend/main process: stamped human diary content, item protection, baselines, manual diaries and their project/deletion records. These share the diary publication directory with generated summaries. |
| `user-behavior/` | Frontend/main process: project decisions, preferences, appearance and other human sidecars. |
| `unattributed/` | Central migration/fallback owner: unattributed historical material, preserving what is actually known. |
| Declared `features/<id>/` paths | Main process through the installed feature's exact data contract. |

Programmatic writers validate these path scopes. Repository credentials are generally repository-wide; this is not a claim of GitHub server-enforced directory ACLs. Ordinary integration cannot edit raw records. Main-only capacity/history maintenance obtains its separate reservation. Unknown/disabled feature data survives transfers without becoming executable code.

Persistent endpoint IDs are `d<32 UUID hex>-<canonical platform>-<slot>`; labels are device-name_platform_slot. The local device identity is bound to a hashed native machine identifier, which is never uploaded. Moving an installation within the same machine preserves identity; copying its private state to another machine fails until an agent registers a new device. Platform slots use a durable high-water mark and are never reused merely because a configuration entry was removed.

## Model-free upload

`collector configure/status/once/watch` uses the same core collector and device lease. Configuration enrolls only explicit sources or selected existing profiles, requires the submitted initial-history choice (`7d`, `30d` or `all`), persists its fixed start and requires no LLM. `collector import-history` can explicitly widen an existing endpoint’s effective start while retaining its original baseline, writer, accepted chain and known-message deduplication. Agent-specific `recordsConfig` maps native paths; `collectRecords` reads real messages and returns precise coverage. Global history and source databases are read-only.

Formal-answer evidence belongs to the adapter. Codex retains final-phase answers and human prompts while excluding commentary/tools/reasoning/injected context/subagent dispatch. Cursor requires an explicit final-answer marker and a finished record; a finished progress bubble is insufficient. Unknown or streaming assistant records remain deferred, with scoped counts, and can upload under the same native key when completion evidence later appears. ChatGPT accepts explicit final answers or the unique ordinary assistant message of a completed turn, and never acquires webpage chats automatically. Genuine-export producers must supply only human prompts and formal answers.

Shared deterministic privacy filtering masks recognized credentials, named passwords and long random-looking strings. Only text and bounded identity/project evidence are serialized; attachments, binary payloads and absolute private project paths are excluded. Text is truncated after redaction at 64 KiB of UTF-8 with explicit head/tail metadata. Batches contain one diary date and at most 1 MiB, with stable native keys, revisions, record sequences and a hash chain. Each raw-record upload round is bounded at 8 MiB and the private checkpoint/outbox at 128 MiB. Main publications prepare bounded date/file batches and select the complete tree atomically without a total-publication 8 MiB cap. Native database copies are temporary; source files are not changed.

The collector reads only its own remote identity/head plus the necessary main-process protocol/consumption/retention files. It does not clone or scan other devices' data. It queues deterministic batches locally, performs a non-forced GitHub ref update, and advances acknowledgement only when the exact remote head proves acceptance. A lost response is reconciled without duplicating records. Network failures retain the bounded queue. A changed writer/chain or unprovable divergence is an agent task, never an automatic destructive reset.

Source adapters exclude pre-baseline and fully confirmed content before limiting each scan's new material, and return a bounded prefix when an offline backlog exceeds one transfer. Confirmation includes project ID/name and sanitized repository evidence, so real metadata changes retain the same native identity as a revision. The core then packs that prefix against the actual serialized pending JSON, identity metadata and every other endpoint's checkpoint within the device-wide queue limit. Unqueued records do not advance accepted identities. A single record or identity map that cannot fit fails explicitly; a large drainable backlog remains pending and continues after confirmations.

Native Codex project IDs survive raw records and derived display descriptors without publishing directory paths. A shared optional `source_binding` links an enrolled original source ID and its original writer; central processing verifies both against the published source before inheriting an exact project's native identity. This evidence persists in derived source metadata, so another main device can validate it without the first device's private profiles. Identity-only repairs preserve published facts and do not invoke summarization. Source platforms and display labels do not establish project identity. Optional `device_os` records the uploader host's real OS; a reader can overlay that verified endpoint metadata for source abbreviations without guessing from its own host.

Optional record `project.membership_status` preserves the source's explicit native project assignment (`project`), outside assignment (`projectless`) or absence of sufficient evidence (`unknown`). A native ID, directory or repository alone does not prove that a conversation belongs to a user-selected project. Missing fields in older records remain unknown. The central display combines genuine observations and the timeline carries that evidence through grouping and manual merges; one-day conversations without positive membership evidence receive neutral automatic color.

## Startup and frontend handoff

The stable `start --plan`/pinned `--plan-id` flow checks current bindings and configuration before execution. Ordinary refresh-open/sync-open starts or reuses the native owner and actionable Web frontend, then hands the requested action to the existing heading synchronization button. It returns after handoff; a browser request does not prove rendering or completed data work. `--no-open` defers browser-owned work, and saved foreground refresh remains explicit.

An explicitly configured autonomous central processor permits automatic integration; a session-only processor requires a real agent continuation. The uploader and published-data timer are independent of LLM availability. Automatic central integration checks new shared raw input rather than relying on activity from the selected local agent alone. Read-only, local-only, demo and unfinished-setup contexts do not acquire personal records or start autonomous model work.

The tray supervises all three responsibilities and declared feature background work. Pause cancels active background/model/network work and prevents new dispatch; Resume restores it. Local human edits remain available. Closing the browser does not quit the owner. Quit cancels owned work and enforces the native two-second total deadline. Restart revalidates completed artifacts and replans unfinished input. Collector-only Linux watch shares its device lease with the tray.

## Operations and publication

| Operation | Current behavior |
| --- | --- |
| `collector configure` | Agent-managed repository/endpoint registration and supported settings; no collection, model or upload. |
| `collector once` / `push` | Scan registered local sources, sanitize/queue text, upload only owned raw paths; no model. |
| `collector watch` | Repeat that bounded model-free operation at the configured interval until cancelled. |
| `refresh` / heading sync | Finish applicable local upload, pull a fixed validated repository input, process new shared material, review projects, publish diaries, then upload diaries and user actions. |
| `sync` | Transfer existing published data, user actions and declared feature data without a model or new diary generation. |
| Published-data/history read | Read existing facts plus human sidecars; no upload, acquisition or model. |
| `migrate-records` | Inspect the one-way layout repair; `--apply` performs the authorized migration after ownership checks. |
| `maintain-records` | Main-only raw/capacity/history policy with proofs, reservations and explicit loss coverage. |

Central refresh pins its input to a validated remote tree and identifies new batch sequences/native revisions programmatically. Changed material is summarized into source facts, then the ordinary project review/integration engine produces the existing overview-first/detail diary shape. A successful source-fact candidate is only prepared work. Real consumption advances only after the matching integrated publication becomes visible. Unchanged data reuses valid results without another model call; today's newly arriving sequences remain incremental rather than freezing the whole day.

An integrated snapshot can reference every diary date while uploading only new
Git blobs. An unchanged day retains its complete accepted value, including its
generation time and serialized property order, across snapshot versions. A
snapshot's own generation time still records the new publication. Before main
synchronization validates an unpublished integrated-day path, it can recover
timestamp-only churn from earlier clients by adopting byte-identical accepted
remote content whenever all other fields match. Existing remote paths, source
packet digests, coverage, nested provenance and genuine historical corrections
are never normalized away.

Background integration stages a complete candidate privately, waits up to
30 seconds for the shared user-data lock, then rechecks source/human revisions
and the active-version comparison before installing it. Pointer replacement
and latest-only cleanup share that lock; failed installation/pointer changes
return this attempt's candidate to private staging. Inference and networking
never run inside that publication lock. Foreground user edits retain their
ordinary immediate conflict response.

The central project review also names conversations from their published briefs in the conversation's language. Missing-title defaults such as `Standalone conversation`, `Unspecified conversation`, `Untitled`, `New chat` and `未命名会话` are not content names or evidence for merging unrelated conversations. The check applies to every source, project ID prefix and kind, including ordinary `project-` identities classified as unknown. Invalid model names trigger bounded retries; a failed review preserves the earlier publication. A normal refresh repairs an existing fallback name even without new raw messages, preserving canonical IDs, facts and provenance. Once named, unchanged input is reusable again. Human-maintained names/identities and genuine directory names retain their existing protection.

The shared consumption ledger distinguishes a true consumed prefix from a resolved prefix containing explicitly disposed raw ranges. `resolved_through_sequence`/`resolved_head_hash`, exact `discarded_ranges` and the latest successful `publication_version`/`published_at` make that distinction bounded and auditable. Prepared facts do not pretend that integration succeeded. Retention bridges summarize proven chain endpoints without fabricating messages. Head/writer/sequence metadata remains even when raw bodies are pruned, preventing old batches from reviving.

Failed inference preserves the earlier usable diary and valid candidate receipts. Failed upload preserves a retryable publication. Concurrent branches retain pending work and direct the user to an agent. Main updates are one validated atomic tree/commit/ref operation; shared source or human data cannot become partially visible because a large candidate was split into several ref advances.

## Reviewed identity and current facts

Source identity, project identity and display name remain distinct. Names or local paths alone do not prove cross-device identity. Native logical IDs and normalized repository evidence constrain grouping; incompatible repository/logical IDs block a merge. The configured model reviews compatible candidates together, including differently named sources, while confirmed negative decisions and explicit user separations remain constraints.

User-maintained names/groups, active merges and detachments stay protected from automatic regrouping. Prior reviewed engineering-workspace membership and validated lineage retain their established constraints. A proposed split must account for the old membership and source-grounded contrary evidence; retired canonical IDs are not silently restored. Ambiguous aliases retain unresolved data rather than guessing a successor.

If derived source facts advance before final integration succeeds, v2 readers continue showing the last validated integrated diary and its embedded earlier provenance. Status stays stale, pending or unusable; new prepared facts do not become readable diaries merely because they exist. Before the first successful integration, only human-created records are visible. A metadata-only deferred-coverage change can rebind the final coverage without an LLM while keeping text, references, original model claims and anchors fixed; unchanged metadata produces no publication. Duplicate display names remain disambiguated across navigation, details and pickers without changing stable project IDs. Opaque native storage IDs remain IDs; readable project names are derived centrally from actual material and do not rewrite original identities.

## Model task ownership

Model schemas expose semantic decisions only. Code owns fixed identities,
membership coverage, dates, names already fixed by accepted identity or real
directory metadata, classifications, source-reference envelopes, hashes and
fingerprints. These values are attached after inference rather than copied by
the model. Complete known targets use closed keyed objects; citations remain
semantic choices within the supplied source/index enums.

Central grouping contracts accepted project memberships, verified native and
repository identities, and reviewed workspace relationships into indivisible
units before prompting. A model can propose additional links between whole
compatible units; it cannot split units or construct representative chains.
Only backward links to precomputed legal targets are offered. Code resolves
transitive links without joining contradictory explicit identities. Current
explicit repository/logical conflicts are host-owned boundaries. Human merges,
separations, names and edited content retain their separate protected path.
When a unit has no remaining semantic decision, it requires no model call or
model prompt/schema budget. Historical published snapshots keep their format.

Daily topic mapping excludes fixed directory/outside/redirect rows. Summaries,
brief revisions, name-review candidates, Todo reviews and milestone assessments
likewise expose only their unfixed semantic values. Generated request schemas
and prompt/strategy versions bind caches and execution receipts; published
identity/provenance/privacy validators remain defensive checks. A malformed
semantic response may still fail validation, but the model is never asked to
re-decide a deterministic rule to repair its output.

## Publication and reservation concurrency

Final central publication serializes its branch write with integration-reservation renewal. It refreshes the reservation and may use a newer branch head only after checking that every selected publication path still matches the observed snapshot. Unrelated remote additions remain in that head; a changed selected path returns to the ordinary merge/conflict flow. The reservation is checked again immediately before updating the ref, and an expired reservation cannot be revived by a delayed heartbeat. After publication, actual remote data and any newer local edits are reconciled locally before the accepted baseline advances. This prevents a concurrent remote addition from being mistaken for a local deletion on the next run. These operations use normal non-forced ref updates.

## Human-maintained data

Human diary edits and manual records remain independent stamped sidecars under `published/`; project merges/separations, colors/icons, preferences and other decisions stay under `user-behavior/` or their declared feature paths. Manual records retain their associated names and deletion tombstones. Optimistic revisions preserve a stale editor's draft and report a conflict. Shared locks, baseline-aware merges and tombstones prevent a later transfer/model run from resurrecting deleted or overwritten content.

Each diary presents its concise overview followed by one numbered list of parallel details. Every detail retains its own stable ID, source-member references and `user_modified` marker; endpoint abbreviations are rendered after the text rather than embedded in model prose. Detail count is independent of the number of overview clauses. Creation and direct editing accept one overview and a variable-length detail list. New manual records persist the list with server-issued user IDs, empty source-member references, `user_modified: true` and `summary_user_modified: true`; clients cannot assign existing IDs or source provenance when creating details. The categorized arrays remain compatibility projections. Existing categorized fact packets and legacy manual records remain valid and are adapted into that list without rewriting history.

Manual project/day prose records its source baseline. Later real facts are added against that baseline, including another endpoint's same-day work; saving the combined view advances the baseline to avoid repeated additions. Saved user details are never replaced by model output, and deleted old facts are not restored from the source baseline. A separately recorded `summary_user_modified` flag protects a human-edited overview verbatim and permits only appended new facts. If only details changed, the next ordinary refresh generates a fresh concise overview from the complete current detail list, even when uploaded raw input has not changed. That overview result is bound to the exact human-content revision; an unchanged reviewed edit is reusable. Human text and identity decisions outrank generated prose. Alias migration requires unambiguous evidence. User-maintenance revision changes during inference invalidate publication instead of overwriting the new edit.

Manual merges retain provenance, dates, counts, coverage and time anchors. Separation and undo preserve complete member scopes with compensating newer stamps. A project still has at most one effective diary per date; its first diary and project creation remain atomic. Appearance batching, undo and optional icon assignment keep their existing ownership and failure behavior. Releasing an icon pin is an explicit stamped user action: it retains the current drawing with automatic ownership, and synchronization cannot resurrect an older pin. Color and icon pins can be released together through the atomic appearance API. Optional decoration failure cannot reverse a valid diary publication.

Diary-publication observers and transfer observers have separate meanings. Automatic companion speech is triggered by a newly published diary for today, with a deduplicated publication event; an unchanged transfer alone does not trigger speech. Disabled features neither load model prompts nor run business hooks, while their saved data remains intact.

## Read validation, anchors and recovery

Readers preserve path/link, schema, size, digest and complete-candidate validation. Git blobs are checked against their object identity before acceptance. Model requests and authentic receipts retain the selected backend/model/reasoning; no silent downgrade or fabricated success is permitted. Incomplete or changed inputs cannot reuse an unrelated successful receipt.

Human-message counts/time anchors use authentic retained human observations and stable identities. Source revisions are not additional human prompts. Existing 04:00 Asia/Shanghai diary dates and browser-local time displays remain independent. Explicit truncation, deferred final state and capacity-disposed days carry only their affected coverage limits; unknown account size or absent attachments alone do not imply missing conversations.

Status distinguishes a pending/checking state, local publication, confirmed upload, usable integration and rendered-page evidence. Shutdown, network failures and conflicts preserve the valid old view and retryable checkpoints. Raw-retention and latest-tree Git-history policy are defined in [DIARY_STORAGE.md](../DIARY_STORAGE.md).

## Code updates are a separate workflow

Script updates require the public clean-checkout update workflow and preserve private state/modules. Changed files can require a verified owner restart; updating files is not proof that the running process changed. Runtime packages exclude personal state, tests, fixtures and historical evidence. A code update is not authorization to collect chats, call a model, upload diaries, dispatch hosted CI or publish a release.
