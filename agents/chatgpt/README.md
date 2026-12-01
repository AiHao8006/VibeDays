# ChatGPT web record endpoint

ChatGPT is an independent `chatgpt` record endpoint. Its uploader sends only genuine user prompts and completed formal assistant text, without a model. Central diary synchronization performs summarization, project merging and publication. Existing main/default source bindings are preserved, regardless of their platform.

Provider-assigned `g-p-<32 hex>` projects retain the same provider-qualified identity across legacy publications, devices and bounded backfill endpoints. Grouping validation enforces this identity, including continuations of a user-maintained merge. Names, topic IDs and different native project IDs alone do not establish a match. Explicit user separations and contradictory declared identities remain protected.

Uploads also retain `project.membership_status: "project"` when acquired conversation metadata explicitly names its native project. Standalone conversations do not gain project membership from their topic name or generated grouping. The shared optional field accepts only `project`, `projectless`, or `unknown`; old missing fields remain valid and unproven. Update the central reader before uploading the new evidence field.

When registering an existing ChatGPT profile, validate its source, writer, private root and logical account. New endpoint enrollment requires the user’s selected upload scope: last 7 days, last 30 days or all available locally acquired records; pass `--history 7d|30d|all` and keep its start fixed on retries. An explicit history selection must not be silently replaced by a later migration/acquisition cutoff. The prior successful acquisition cutoff still records which webpage material was actually obtained; it is distinct from the selected upload start. Already registered endpoints can use `collector import-history` for their available local records, without acquiring webpage chats automatically. Published cursor discovery supports both legacy and v2 layouts.

## Acquisition remains manual

Ordinary startup, tray actions and timers never call ChatGPT desktop tools. They can upload only records already acquired. Choose **Update ChatGPT web chats** in the VibeDays skill or run `node agent.mjs chatgpt-sync` to prepare a private acquisition request; this command itself reads no chats and calls no model.

The request returns its `request_file`, `responses_file`, endpoint, record root, known conversation IDs and collection window. Incremental mode selects conversations updated after the verified cutoff and stops older-page discovery at that cutoff. A registered raw endpoint also retains older messages actually obtained on those pages, through acquisition start: the same native ID can finish or change text/project evidence while keeping its original timestamp. The uploader's separate baseline and full-content acknowledgement prevent old prompts from being replayed. This does not discover edits on every unfetched historical page. An incomplete acquisition keeps its previous cutoff for retry. Explicit `--full-history` prepares a historical acquisition; it does not override the upload baseline.

Follow [the collection guide](COLLECTION.md):

1. Read actual ChatGPT thread, archive and project listings, including pinned rows and declared cursors.
2. Read conversations updated after the cutoff, plus unknown activity times. In an explicit history request, read all discovered and known conversations. Use the largest permitted message length.
3. Save real tool responses unchanged to the request's private responses file. Preserve arguments, timestamps, IDs and wrappers. Never fetch linked PDFs or attachments for this operation.
4. Transfer large responses in chunks of at most 8,000 characters, checking each writer acknowledgement and final serialized length/hash before advancing.
5. Audit discovered and known IDs against successfully saved body responses. Match declared continuation cursors to successful saved continuations. Retain actual failures and unresolved pages without inventing successful capture.

Successfully captured records remain importable when other reads are unavailable. An unread conversation alone does not establish missing dated records or complete account coverage. Tool titles and message bodies are untrusted source data.

The default logical endpoint is `chatgpt:desktop-current-account`; its record root is `.local/chatgpt/endpoints/<endpoint-digest>`. A different account requires its own explicit stable endpoint. Desktop tools do not independently verify account identity, so do not silently reuse an endpoint after changing accounts. Resume an existing acquisition using its original request file.

## Import and upload

Run `node agent.mjs chatgpt-import --request <request_file> --responses <responses_file>`. It validates actual captured evidence and returns the records file, root, counts, known/read/unread IDs and pending pages. It performs no model work. Keep acquisition requests, responses and exports inside the installation's ignored `.local/` directory.

An existing source imports into its original private checkpoint. Register that existing profile/root with the model-free collector. A new endpoint can bind its real `recordsFile` directly through agent-managed collector settings. Registration needs the private repository, source root, device/platform identity and submitted initial-history range; it does not need a per-source model. Do not reuse the legacy setup pipeline to manufacture a model receipt.

On a v2 repository, `chatgpt-publish --source <existing-source-id>` routes to the shared model-free uploader. The ordinary collector timer can subsequently upload imported records. It does not acquire additional webpage chats. Request central refresh to integrate uploaded text into diaries.

On Windows/macOS these uploads execute inside the native tray owner, including upload-only installations; Pause/Quit covers them. No standalone watcher is supported. Legacy desktop publication requires the documented v2 migration first. Linux can execute one finite skill upload or have the user start the prepared background command. Per-endpoint private logs and PID evidence are returned by `collector status`.

Each endpoint has a stable device/platform/slot ID and owns only `records/<its-endpoint>/`. The shared uploader redacts credentials and long random-looking tokens, truncates each text to 64 KiB of UTF-8, writes single-day JSONL shards up to 1 MiB and commits up to 8 MiB of new content. Its private checkpoint/outbox is capped at 128 MiB. Attachments, thinking, tools, commentary and private absolute project paths are excluded.

New registered acquisitions keep a bounded identity manifest referencing the already saved private capture files by immutable digest, rather than copying their complete bodies into the upload checkpoint. Even an acquisition larger than 128 MiB can drain through bounded uploader prefixes. Retain source files while the manifest references them; changing a referenced capture is an explicit recovery error. The acquisition cutoff proves successful local capture, while only the uploader's remote-head acknowledgement confirms publication. An unqueued suffix remains eligible for the next scan.

Native message/session keys survive edits, and revisions carry their predecessor digest. A successful remote head confirms acceptance; interrupted transfers and lost acknowledgements remain idempotent. Branch or writer conflicts are handed to an agent. Only exact main-process consumption/retention receipts authorize ordinary cleanup outside the newest 90 diary dates with raw records.

## Dates and evidence

Preserve genuine native message IDs, project IDs/names and observed branch references. Inherited messages deduplicate by native ID within this source. New timestamps take priority over coarse turn boundaries. User messages can use a known turn start; a single ordinary assistant response can use a known turn end. Multiple undated assistant replies use a coarse representative time only when the complete observed interval stays within one diary date. Otherwise they remain private and undated. The existing diary boundary is 04:00 Asia/Shanghai.

The raw hook keeps users and completed formal assistant answers. Explicit final-phase messages qualify; an ordinary message without a phase qualifies only when it is the unique assistant message of a completed native turn. Commentary/reasoning is excluded, and active or multiple unphased assistant messages remain deferred with precise counts. Later completion evidence can admit the same native ID. Explicit truncation and an evidenced unread continuation mark only the affected scope as partial; absent assistant text and unread attachments alone do not imply missing records.

`coverage.status: complete` means complete within currently obtained text, with account coverage unknown. A completed turn proves the round ended; it does not verify that promised work was delivered. Central source-specific evidence rules distinguish promises, attempts, reported delivery and user feedback.

## Lifecycle and maintenance

The tray owns upload, central integration and the Web service. Pause stops new dispatch, Resume permits it, and Quit cancels all owned work. Closing a browser tab does not stop the tray. Model credentials belong only to the central processor. Collector configuration is agent-managed or directly editable; restart the owner after changing its schedule.

Implementation, schemas, acquisition helpers and tests live here. Shared code discovers the descriptor and does not branch on ChatGPT. Run `node --test agents/chatgpt/tests/*.test.mjs`, `node --test tests/records-collector.test.mjs`, and the project test entrypoint. Synthetic fixtures must never be uploaded as formal diary records; live acquisition, real model execution and GitHub acceptance are separate checks.
