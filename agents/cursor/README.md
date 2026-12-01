# Cursor record endpoint

This adapter exports genuine local Cursor text for the model-free uploader. The central diary process owns all LLM summarization and project integration. A Cursor source stays Cursor regardless of which model the central process uses.

New endpoint enrollment requires the user's native-choice answer: last 7 days,
last 30 days or all available records. Pass `--history 7d|30d|all` and keep the
selected absolute start fixed on retries; registration time is not the default
collection boundary. Previously enrolled endpoints can explicitly import
history through `collector import-history --source <endpoint> --history
7d|30d|all`, preserving identity and accepted checkpoints. See [initial history
import](../../docs/INITIAL_HISTORY.md).

## Configure and acquire

Register the actual Cursor `User` directory containing `globalStorage/state.vscdb` and `workspaceStorage`, with its existing source/profile binding when present. Collector settings and the selected history start are managed by the agent in `.local/records-settings.json`; no local model is required. A device/platform/slot identity is allocated once and reused. Do not create an empty fallback directory to represent history.

Default native roots are `%APPDATA%/Cursor/User` on Windows, `~/Library/Application Support/Cursor/User` on macOS, and `~/.config/Cursor/User` on Linux. Explicit roots and saved profile/database bindings take precedence. Verify the actual native files before enrollment; portable or custom installations may use another root. Reuse an already registered endpoint and its immutable baseline. No eligible input within the saved selected range is a valid `no_new_input` result. A requested wider history import uses the public action above; never widen a baseline merely to manufacture test evidence.

The native exporter copies the configured database and live WAL into the installation's ignored runtime, then opens only the copy with read-only SQLite and extension loading disabled. It never opens the original database for writes. Configured paths are accepted on Linux and other platforms, but actual native schema compatibility must be checked there. Automatic availability is not a claim of complete history.

With only a genuine imported export available, the adapter can read its private checkpoint. Legacy imports use the module's `schema_version: 1`, `provenance`, and `messages` envelope. Messages require real stable session/message identities, a timezone-qualified timestamp, user/assistant role, text and genuine project metadata. Imported records must already contain only human prompts and formal assistant answers. Unsupported databases require a genuine supported export or a reported collection blocker.

The raw `collectRecords` path excludes subagent sessions, simulation/system/tool/reasoning bubbles, commentary and unfinished/streaming replies. Assistant text requires an explicit final-answer phase/marker; a finished ordinary bubble alone does not establish that it is a formal answer. Unknown final state remains deferred with precise coverage counts while human prompts continue uploading. If native completion evidence later appears, the same native message ID becomes eligible without inventing a replacement. Only the visible `text` field is exported; attachments, thinking and tool-result fields never enter uploaded material. Native formats without usable formal-state evidence remain a reported collection limitation.

## Upload and recovery

The tray timer or Linux collector scans enrolled endpoints at the configured interval (one hour by default), without an LLM. `cursor-publish` and `cursor-prepare` on a v2 repository upload only the selected profile's registered Cursor endpoint or matching native root. On Windows/macOS they use the installation's unified tray owner and honor Pause/Quit; they cannot start a separate foreground uploader. Linux uses one finite upload. A read-only invocation cannot upload. Per-source model-result import is retired there. Diary integration is requested through central refresh.

On Windows/macOS a legacy diary must first follow the shared `migrate-records` workflow. These two commands report `CURSOR_MIGRATION_REQUIRED` instead of starting the retired per-source upload/model path outside the tray.

The shared upload layer redacts credentials and random-looking strings, limits each message to 64 KiB of UTF-8, shards by diary date at 1 MiB, limits new commit content to 8 MiB and bounds the private checkpoint/outbox at 128 MiB. Stable native keys distinguish a revision from a new human message. No absolute private project path or attachment is published.

The native database iterator filters pre-baseline and confirmed text before applying its new-record budget. It stops at a bounded prefix instead of rejecting the complete history when a backlog is large. Only the uploader's durable queue advances accepted identities; later scans resume the remaining native messages and still detect real edits to a confirmed ID. Temporary database copies are removed after a scan and before the next scan, including remnants from a killed owner.

The uploader owns only `records/<its-endpoint>/` and does not clone other endpoints. Upload confirmation advances only after the remote head proves acceptance. Interrupted transfers remain retryable. Divergent writers/branches require an agent; the program never force-pushes or invents an alternative source to escape a conflict.

Main-process receipts authorize ordinary deletion of consumed batches outside the newest 90 raw-record diary dates. Shared capacity/history maintenance is independent. Tray Pause/Resume controls work dispatch; Quit cancels all owned work, while closing the browser leaves the tray running.

## Coverage and tests

Dates retain the 04:00 Asia/Shanghai boundary. Hidden, unsupported, remote, deleted or undated records cannot establish complete history, so Cursor coverage remains partial. Stable imported IDs and evidence must never be fabricated. Legacy conflicting-ID imports fail instead of overwriting their checkpoint.

Implementation, export schemas, wrappers and tests stay in this directory. Run `node --test agents/cursor/tests/*.test.mjs`, `node --test tests/records-collector.test.mjs`, and the project test entrypoint. The source-byte, WAL, link-refusal and recovery checks use synthetic databases. Real-device export and GitHub round trips need separate evidence.
