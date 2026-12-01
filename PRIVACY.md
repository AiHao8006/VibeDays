# VibeDays privacy notice

[简体中文](PRIVACY.zh-CN.md) · Updated: 22 November 2026

VibeDays runs on your computer and creates a journal from the coding-agent records and ChatGPT web chats you select. Your configuration determines the history it reads, the model that processes it, and the private Git repository used for synchronization. This notice describes this application; external coding agents, model providers, Git hosts, and modified versions have their own behavior and policies.

## Data read and stored

| Data | Use and storage |
| --- | --- |
| Selected agent records | Supported collectors read conversation text and available project, repository, date, and activity metadata. Enrollment fixes a from-now baseline; later messages in an existing conversation remain eligible. The uploader selects user prompts and completed final assistant replies, excluding reasoning, progress commentary, tools, injected instructions, attachments and binary payloads. Original history is read without modification; private exports and collection caches may be stored inside the installation. Coverage depends on the collector and available records. |
| ChatGPT web chats | A manual update in an Agent environment with the required ChatGPT tools (for example desktop Codex) obtains currently available conversation text, message identifiers, timestamps and project membership through its connected chat tools. Acquisition responses and checkpoints stay in the installation's private `.local/`; sanitized selected text is uploaded to that ChatGPT endpoint's record directory for later centralized processing. This does not establish whole-account coverage. Linked PDFs and attachments are not read by this collection flow. |
| Sanitized conversation text | Deterministic secret-pattern and random-token masking runs before upload. Messages are limited to 64 KiB UTF-8 by default, retaining approximately the first 48 KiB and last 16 KiB within that limit, including the truncation marker. Text shards are at most 1 MiB; no image or file payloads are uploaded. These records are stored in your private data repository under `records/<endpoint-id>/`. |
| Model inputs and results | Requests can include selected conversation excerpts, project context, existing notes, and enabled-feature evidence. Requests, results, receipts, and diagnostics may remain in private local runtime directories. |
| Published journal | Summaries, project names and identifiers, dates, source identities, coverage and processing evidence, integrated notes, manual edits, shared preferences, and enabled-feature data are stored in the selected data checkout and are eligible for Git synchronization. |
| Configuration and credentials | Device paths, writer identity, model configuration, backend authentication material, and runtime state remain in private directories such as `.local/` or `.runtime/`. A backend may create a local authentication copy for an isolated process. These files are excluded from diary publication and runtime release packages. |
| Browser state | The local interface may use browser session/local storage for reading position and interface or feature state. Application diagnostics stay local. |

Published feature data can include message counts, activity times and waves, todos, completion evidence, and medals. Identifiers can reveal relationships between agents, devices, and projects. Pattern masking favors privacy and can remove ordinary identifiers or technical strings. It can also miss a secret; neither sanitized text nor derived summaries are guaranteed anonymous or secret-free. Inspect the destination and source selection before enabling uploads.

Formal-answer selection depends on native completion evidence. Unknown or active assistant records remain deferred with scoped coverage, rather than being guessed final. Device registration reads the native machine identifier to retain only a local hash for copied-configuration detection; neither that identifier nor its fingerprint is uploaded.

## Data sent to other services

- **Your model backend:** a CLI backend may send prompts to its provider; an API backend sends them to its configured service; a session backend hands a request to the coding-agent session that processes it. Running a CLI locally does not imply local-only inference. Provider retention, training, account, and regional settings apply separately.
- **Luna with an API key:** the URL and key stay in your scripts installation's private `.local/` directory. The key is used to authenticate requests to the chosen HTTPS endpoint. Neither value is included in the web interface, configuration exports, receipt metadata or diary synchronization. OpenAI requests set `store: false`; provider data policies still apply.
- **Your private Git repository:** model-free collectors upload sanitized conversation text only to their own endpoint directories. The frontend/integrator downloads these records and synchronizes published notes, user behavior and declared feature data. Original full exports, private model request/result files and credentials remain outside that publication scope. Derived notes and feature evidence can still contain personal information.
- **Distribution services:** obtaining code, updates, or runtimes can contact their hosting services, which receive normal connection/account metadata separately from diary publication.

The application has no maintainer-operated journal server and no built-in automatic upload of diary content or diagnostic telemetry to the maintainer. An external agent assisting with installation, configuration, or debugging may itself process files under its permissions and service policies.

## Automatic work and local access

A configured model-free uploader checks its selected local endpoints at the saved interval (one hour by default), even without an AI configured or an open browser. Any configured frontend can integrate newly arrived records with its selected processor. With autonomous processing, `autoSyncOnOpen` can run integration when the diary opens, and a separate hourly policy checks remote increments while the app runs. `syncIntervalMs` controls another model-free transfer of published/user data. Review these independent schedules, the uploaded source scope, processor and private repository before use. The tray's total pause cancels active model/network work while preserving local reading/editing; quitting stops the supervised processes. Reopening restores configured schedules.

Acquiring new ChatGPT web chats requires the explicit **Update ChatGPT web chats** action in an Agent environment with the required ChatGPT tools (for example desktop Codex). Ordinary opening, tray actions and background timers do not acquire them; later processing and synchronization may use material already imported.

The Web service binds to `127.0.0.1`. It is not a hosted multi-user service or an isolation boundary against software or people with access to your computer. Protect your operating-system account, browser profile, installation, and repository access.

## Retention and deletion

Current diary retention preserves all published dates. Each online collector normally removes only its own consumed raw text older than its most recent 90 days with conversation activity; unprocessed text can remain longer, and offline collectors have no ordinary cleanup proxy. Under repository pressure, the main maintenance role removes oldest consumed raw text first and may then remove oldest unprocessed text, recording explicit coverage gaps. It never deletes original agent histories or published diary/user/feature content to meet that raw-text policy.

The main maintenance role may compact only the data repository's `main` history every 30 days or under capacity pressure, preserving the current complete tree while discarding earlier commits. Collector uploads and ordinary synchronization never force-update history. Rewriting reachable history does not guarantee immediate GitHub storage reclamation or removal from old SHA links, forks, clones or backups. See [storage and maintenance](docs/DIARY_STORAGE.md). Private files may remain after quitting; disabling a feature preserves its saved data.

You can edit or delete journal entries in the application. Removing an installation or data checkout does not remove other devices' copies, backups, remote Git history, or data held by a model provider. Broader deletion requires handling those locations separately through the relevant host/provider controls. Stop the application and preserve anything you need before removing local private directories.

## Security and sharing

Private repository access controls and transport security do not provide application-level end-to-end encryption of journal files. People with access to local files, the repository, or its copies may read them. Keep the data repository private, restrict collaborators, and inspect notes, feature evidence, screenshots, and logs before sharing. Never submit raw history, credentials, or an entire `.local/` directory in a public issue.

## Demonstration mode

The local demo uses a frozen reviewed corpus and independent per-page storage; reloading restores the sample data. It does not read personal history, call a model, or synchronize Git. Sanitized VibeDays development summaries are the sole owner-authorized real-content exception; other project narratives and all activity/source/feature metadata are simulated. See the [demo guide](docs/DEMO.md).

## Questions and changes

Ask the agent assisting with your installation to inspect its actual configuration before sharing diagnostics. General questions can be raised through the project issue tracker when available, without private records. Review this notice when collectors, backends, features, storage, or network behavior change. Its date identifies this revision rather than a guarantee about external services or modified copies.

The bundled macOS Node archives are verified and unpacked locally under `.local/bundled-node/` on first launch. This bootstrap makes no network request and the verified runtime cache remains installation-local.
