# agent-session

Bound private request/result handoff to an agent conversation. Receipts retain producer_attested evidence and never claim API authentication.

In storage v2 this backend serves Agent-directed central integration, not raw record upload. A real Cursor producing conversation can use Composer 2.5 standard with Fast off; Grok 4.7 / low remains selectable. Older Cursor source-processing defaults, existing profiles, desktop choices and interrupted legacy setup bindings remain compatibility behavior, not model requirements for new raw endpoints.

```json
{"backend":"agent-session","model":"composer-2.5","reasoning":"default","fast":false}
```

`default` is model-managed reasoning, not a Composer LOW setting. `fast` must be explicitly false; Fast variants, missing speed declarations and other efforts are rejected. The script cannot select a Cursor model or turn off Fast in its UI. The producing conversation must use the real requested model and settings; otherwise stop and report the necessary model selection. Session mode remains Agent-owned and cannot automatically refresh from the Web or run after its conversation closes.

## Request/result protocol

Grok uses the unchanged `protocol_version: 1` contract with `model: "grok-4.7"` and `reasoning_effort: "low"`. Composer uses `protocol_version: 2`, `model: "composer-2.5"`, `reasoning_effort: "default"`, and `fast: false` on both request and result. All versions bind `source_id`, `operation`, `prompt_hash`, `schema_hash`, the supplied schema and actual producer. Here `source_id` binds the processing request context; it does not assign a model to an upload endpoint. Results retain `provenance: { "kind": "agent_session", "producer": "cursor", "generated_at": "<actual ISO timestamp>" }` when the actual producing conversation is Cursor, with schema-valid output under `output`. Never copy a model identity onto output made by another model.

Composer receipts and invocation metadata also record `fast: false`, with `authentication_verified: false` and producer attestation. These declarations do not establish that the script verified Cursor's live model/toggle. Existing Grok requests, results and receipts remain valid without a new speed field. New Composer integrations use `composer-integration-1` / `composer-…` with model-managed effort; Luna/Grok versions and their digests remain readable and unchanged.

All devices sharing Composer integration publications need readers supporting this format; older readers must upgrade before synchronizing those publications.

See [processing](../../README.md) for the shared interface and validation commands.
