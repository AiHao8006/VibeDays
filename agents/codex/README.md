# Codex record endpoint

This adapter reads the explicitly configured local Codex history and uploads only genuine human prompts and completed formal answers. It never calls a model. Central synchronization owns diary summarization, project review and integration; processing configuration does not change record-source identity.

## Configure and run

For Linux/WSL follow [the ordinary-user setup runbook](../../docs/LINUX_UPLOADER.md). Resolve the actual `CODEX_HOME` (or this user's default home), verify the selected existing readable root, and register its absolute path. Explicit and saved roots take precedence over environment discovery. A missing/unreadable root fails with `CODEX_RECORD_ROOT_UNAVAILABLE`; an existing empty home remains a valid empty scan. Do not create a fallback directory or move the immutable enrollment baseline to hide a source error.

Register the real `~/.codex` or custom `recordRoot` through the agent-managed collector settings. Do not discover or enroll another account implicitly. Before new registration ask through the native choice UI for last 7 days, last 30 days or all available records and pass `--history 7d|30d|all`. The endpoint keeps its device/platform/slot identity and native binding, and persists the submitted fixed start separately from registration time. It imports eligible existing messages in that scope, then new messages/revisions incrementally. Already registered endpoints can use the finite `collector import-history --source <endpoint> --history 7d|30d|all` route without resetting their writer/checkpoint. See [initial history import](../../docs/INITIAL_HISTORY.md).

The tray owns the uploader timer together with integration and the Web service. The shared Pause action stops dispatch; Quit cancels all owned work. Linux can run the same model-free collector once or watch loop from the public CLI. The default scan interval is one hour and is configurable in `.local/records-settings.json`. Configuration changes take effect after restarting the owner.

The uploader writes only `records/<its-endpoint>/` in the private data repository, using the GitHub API rather than cloning other devices' records. It reads the main process's protocol and exact consumption/retention receipts. It cannot publish diaries, maintain another endpoint or resolve a branch conflict automatically. A conflict retains its private queue and directs the user to an agent.

## Retained material and privacy

`collectRecords` streams the configured JSONL files with a dedicated private runtime. A first pass retains only native identity/deduplication metadata; a second pass excludes pre-baseline and confirmed material before selecting a bounded upload prefix. It does not advance a source cursor past text that has not entered the durable queue. A backlog larger than the queue drains over successive confirmed scans. The legacy model-packet parser and cache are separate.

It retains user text and `final`/`final_answer` assistant text, excluding commentary, reasoning, tools, system/developer injections, subagent dispatches, guardian reviews and diary-processing tasks. Loaded skill envelopes (the native `<skill>` block with name/path headers) are injected instructions, including when stored with the user role. They are stripped with the same body filter used by message counts, time means and heartbeat statistics; mixed envelopes retain the real request. Referenced-chat wrappers are removed while the actual user request remains. Images, attachments and tool results are not uploaded.

Some newer desktop logs project one image-bearing user message twice: a response image wrapper followed by a clean completed user record. The v2 scanner treats that pair as one message only when both records have the same explicit native turn, are physically adjacent, and match in text, image count and the short timestamp window. It retains the completed record's native identity and excludes the image wrapper from upload. Independent repeated prompts and older response-only image messages with user text remain distinct retained text; image bytes are never uploaded.

The shared upload boundary redacts known credentials, named passwords, tokens and long random-looking alphanumeric strings before truncating each text to at most 64 KiB of UTF-8, with an explicit head/tail truncation marker. Privacy filtering can also remove code-like random identifiers. Project evidence contains stable IDs/names and sanitized repository identity, without absolute private paths.

Native session/message identities remain stable across content revisions. Each published revision has an endpoint sequence and content digest. Batch files are single-day JSONL shards no larger than 1 MiB; commits transfer at most 8 MiB of new data and the local checkpoint/outbox is bounded at 128 MiB. Failed uploads retain their queue, and a lost acknowledgement is reconciled against the exact endpoint head.

When the native catalog supplies a genuine Codex project ID, the uploader retains it as `project.codex_project_id`; directory names and agent/platform labels do not manufacture this identity. An enrolled legacy source can publish a shared `source_binding` containing its original source ID and original writer. Central processing verifies that writer against the published source before reusing matching project evidence. Neither this bridge nor native IDs disclose absolute project paths. Endpoint metadata records the collecting host's actual supported `device_os`, rather than the displaying machine's OS.

The uploader separately retains optional `project.membership_status`: `project` for an explicit native/legacy thread assignment, `projectless` for an explicit outside assignment, and `unknown` for a directory fallback or missing metadata. A native project ID or repository alone does not prove thread membership. Central display keeps this evidence through grouping and manual merges; one-day tasks without positive native membership use neutral gray unless a person explicitly fixes their color. Older records without this optional field remain valid and unproven. Consumers must be updated before uploading records with the new field; old strict readers cannot consume it.

Only main-process authorization can make a consumed batch eligible for ordinary cleanup. The default retains the newest 90 diary dates with raw records. Repository capacity and Git-history maintenance are separate shared policies; removing a working-tree file does not itself erase Git history.

## Dates and evidence

The adapter reads session files and available native project metadata without modifying them. Message timestamps determine diary dates, with the existing 04:00 Asia/Shanghai boundary. Missing native membership stays unknown. Unsupported or changing records remain explicit coverage limits. Parent projections deduplicate within their real tree; independent identical messages remain distinct.

Opaque ChatGPT Work storage IDs remain stable project identities. Their readable names are determined centrally from genuine uploaded material; normal engineering directory names retain their established rules.

## Maintain and test

`index.mjs` declares lazy hooks. `scanner.mjs`, `projects.mjs` and `counts.mjs` own source parsing and evidence; shared upload policy is under `core/records/`. Legacy model-packet helpers remain for migration validation and isolated historical tests, not the v2 uploader path.

Run `node --test agents/codex/tests/*.test.mjs` and `node --test tests/records-collector.test.mjs`, then the project test entrypoint. Synthetic tests do not establish live-device, model or GitHub acceptance. See the architecture and extension guides before changing shared contracts.
