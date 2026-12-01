# codex-cli

CLI executable discovery, isolated child environment, capability probes, invocation and receipts. In storage v2, central diary summarization uses HIGH reasoning; raw endpoints do not need a CLI processor or model. The optional companion retains its independent LOW-reasoning invocation described below, and legacy fixtures retain their recorded processing identities. Set the central processor model to `luna-latest` to automatically follow stable OpenAI Luna releases available to the signed-in account. Explicit concrete Luna IDs remain supported pins.

```text
node agent.mjs processing --set '{"processing":{"backend":"codex-cli","model":"luna-latest","reasoning":"high"}}'
```

The resolver uses the official Codex app-server `model/list` API, including pagination, and chooses the greatest numeric Luna release. Stable aliases take precedence over dated snapshots of the same release. Other families, preview suffixes, hidden models and unavailable entries cannot be selected. The required effort is preserved; an incompatible new Luna fails before inference. The private catalog expires after one hour and is bound to the login account. A failed catalog refresh can reuse that account's last catalog offline; an authoritative list containing no Luna fails. No model is invoked to discover models. Cancellation closes the catalog subprocess.

Each operation pins one concrete model before calculating cache identities. The CLI arguments, returned metadata, private receipts and new publications record that concrete ID rather than `luna-latest`. Unchanged historical source facts retain their recorded model and are not regenerated solely because a new Luna was released. Original Codex history, login and model caches remain read-only. The independent companion uses the same latest-Luna policy with LOW reasoning. Configuration changes take effect on the next application start.

Official protocol: [Codex model listing](https://learn.chatgpt.com/docs/app-server#list-models-modellist). The current baseline is [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna); future version selection depends on the live account catalog.

`invokeCodex` accepts `executionProfile: 'chat-only'` for the optional companion.
The companion explicitly passes `reasoningEffort: 'low'`.
This scoped override is accepted only with `chat-only`; summary calls retain
HIGH and reject a LOW override. CLI arguments, returned metadata and private
receipts record the effort actually requested for each invocation. Existing
HIGH receipts are preserved.
It requires verified CLI isolation flags and execution-related feature switches,
disables command tools, hooks, agent spawning and external application capabilities,
uses an allowlisted child environment, and keeps read-only sandboxing with approvals
set to `never`. User configuration and rules are ignored. Unsupported isolation
fails before inference rather than reverting to the summary profile. A remaining
internal tool such as `apply_patch` is still constrained by the read-only policy;
this profile does not claim the CLI has an empty tool list. Unexpected tool events
terminate the chat and cannot produce a successful receipt. The ordinary summary
profile and its receipt format retain their existing behavior.

See [processing](../../README.md) for the shared interface and validation commands.
