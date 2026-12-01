# Model processing

In storage v2, diary model work belongs to the central integrator. For example, its configured Codex CLI processor can summarize uploaded Cursor records. Raw record endpoints do not select or call a model; their collection belongs to `agents/`. Prompts, project semantics and map/reduce validation belong to `core/`. Optional features retain only the independent processor choices explicitly implemented by that feature.

## Backends

| Directory | Execution | Evidence |
| --- | --- | --- |
| `backends/codex-cli/` | Isolated project-local CLI execution | Concrete Luna/HIGH request; verified CLI success and local receipt |
| [`backends/openai-api/`](backends/openai-api/README.md) | Responses API at a trusted, privately configured HTTPS endpoint | Latest Luna or a concrete pin with high reasoning; validated structured response and local API receipt |
| `backends/xai-api/` | xAI Responses API | API response, model identity, authentication and receipt |
| `backends/agent-session/` | Request/result handoff to a usable agent conversation | Bound producer attestation; no API authentication claim |

Existing processor selections, legacy source defaults, provider names and receipt formats are retained for their actual consumers and compatibility fixtures; legacy per-source processing does not configure v2 upload endpoints. `codex-cli` and `openai-api` support `luna-latest/high` or a concrete Luna pin. `xai-api` and `agent-session` support `grok-4.7/low`; Agent-directed integration using a real Cursor conversation can select `agent-session` with `composer-2.5/default` and `fast: false`. `default` denotes Composer's model-managed reasoning. No backend substitution occurs on failure. See the [session protocol](backends/agent-session/README.md) and [Codex backend](backends/codex-cli/README.md).

## Interface

Each backend directory exports a default descriptor from `index.mjs` with `id`, `contractVersion: 1`, `prepare(config)`, `invoke(config, prompt, options)` and `validateReceipt(config, receipt, expected)`. The registry discovers directories using the shared module loader and rejects incompatible or duplicate identities. A new supported model selection also needs a deliberate update to the processing configuration contract.

Catalog-driven processors may provide `resolveModel(config, options)` to pin the current concrete model before the workflow reads caches or constructs publication identity.

Use `prepareModel` and `invokeModel` from `index.mjs`. Invocation returns `{ result, receipt, metadata }`; options retain schema path, progress reporting and prompt/strategy identity. The caller also validates semantic coverage and operation-specific receipt fields. Existing exports from the summarizer and Grok facade resolve to the same functions, preserving audited-invoker identity and cache behavior.

Private requests, credentials, subprocess homes, caches and receipts remain under the project. Global agent history and login sources remain read-only. The Codex backend owns executable discovery and runtime authentication copies. Shared Grok schema/protocol helpers do not combine API authentication with agent attestation.

Run `node --test processing/tests/*.test.mjs tests/summarizer.test.mjs` for backend, receipt and summary compatibility tests. These use synthetic inputs and responses; passing them does not establish a live model call or production upload.
