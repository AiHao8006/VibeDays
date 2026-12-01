# Genuine export record adapter

This fallback accepts genuine exports from frameworks without an installed native collector. It does not discover undocumented APIs or invent conversations. The v2 `collectRecords` hook reads locally imported user prompts and formal assistant answers for the shared model-free uploader; diary summarization belongs to the central processor.

New endpoint enrollment requires the user's native-choice answer: last 7 days,
last 30 days or all available records. Pass `--history 7d|30d|all` and keep the
selected absolute start fixed on retries; registration time is not the default
collection boundary. Previously enrolled endpoints can explicitly import
history through `collector import-history --source <endpoint> --history
7d|30d|all`, preserving identity and accepted checkpoints. See [initial history
import](../../docs/INITIAL_HISTORY.md).

## Configure and import

Register the actual framework kind and explicit record root/profile in agent-managed collector settings, with the private repository and submitted initial-history range. Source identity is separate from processing configuration. A repeated registration reuses its device/platform/slot and writer identity; source names are not guessed from model names.

A legacy genuine-export input has `protocol_version: 1`, its actual `producer`, `projects`, and `records`. Each record requires a stable native message/session ID, a genuine timezone-qualified timestamp, a user or assistant role, text and valid exported project references. Producers must exclude system messages, reasoning, progress, tool output, agent dispatch and attachments before importing into this generic visible-text protocol. Unsupported formats require their own adapter rather than fabricated fields.

Keep original exports and private checkpoints inside the installation's ignored runtime. The shared uploader alone selects their approved text for the data repository, redacts credentials/random-looking strings, truncates to 64 KiB per message and shards at 1 MiB. It publishes no private absolute paths or attachments. No LLM or per-source model configuration is needed to upload.

## Identity, recovery and coverage

Stable native keys and revision digests distinguish edits from new messages. The uploader advances its acknowledgement only after the remote endpoint head proves acceptance. Its queue is bounded at 128 MiB and commits transfer at most 8 MiB of new content. Conflicts require an agent; the uploader cannot write another endpoint or force a ref update.

The configured baseline excludes already-existing historical messages during migration. Later messages in an old session can upload normally. Diary dates retain the 04:00 Asia/Shanghai boundary. Genuine exports remain partial evidence of account history; hidden, unsupported, deleted, remote and undated records are not reconstructed.

Only main-process exact consumption/retention receipts authorize ordinary cleanup outside the newest 90 raw-record diary dates. Repository capacity and Git-history maintenance are shared policies. Tray Pause and Quit control this uploader together with central integration and the Web service; Linux uses the same once/watch collector business functions.

## Maintain and test

`records.mjs` owns genuine export validation and normalized snapshots. `index.mjs` supplies the discovered fallback hooks; explicit `recordAdapter: imported-records` retains the source binding. Historical model-packet helpers remain for migration validation and isolated legacy tests, not the v2 upload path.

Run `node --test agents/imported/tests/*.test.mjs`, `node --test tests/records-collector.test.mjs` and the project test entrypoint. To add native support, create a sibling adapter with its own parser, evidence, schemas, tests and documentation under the extension contract. Do not add framework-specific branches to core.
