# User message counts

Bubble counts represent human user messages in that project's diary day, from 04:00 Beijing time to 04:00 the next day. A session spanning dates contributes its messages to the respective dates. Assistant messages, tools and explicitly identified subagent dispatches do not contribute. Counts describe available collected records; existing source coverage limitations remain unchanged.

## Compatible publication

Sources publish an optional extension inside the already extensible daily `coverage` object:

```json
{
  "user_message_counts": {
    "version": 1,
    "projects": {
      "original-project-id": {
        "count": 15,
        "input_hash": "the original daily input fingerprint",
        "summary_hash": "the hash of the eight published project fact fields"
      }
    }
  }
}
```

The eight summary fields, display anchors, publication protocol version and integrated fact format retain their existing contracts. Older readers accept and preserve the coverage extension. New readers accept old publications without it. Counts are added during packet preparation, leaving raw snapshots, collector fingerprints, summary text, model receipts and source identities intact. Curation can rebind a count after rewording only if the project identity, input fingerprint and distinct conversation references remain unchanged.

A valid zero is displayed as zero. Missing, invalid or stale evidence falls back to the existing distinct conversation count. Each independent source contributes its known user count or its temporary fallback. If any source falls back, a small star follows the total; only the star carries a tooltip identifying those sources and explaining the substitution. When those sources publish counts, the star disappears during ordinary publication polling. The count and star inherit the existing title color; other bubble geometry and interactions retain their behavior.

Raw project identities are used before aliases and cross-source grouping. Same-source aliases sharing conversation references cannot be safely summed without message-level allocation evidence, so the shared references fall back to one distinct-conversation union. Ambiguous topical splits and unavailable human/agent classification also retain the fallback.

## Model-free local backfill

The maintenance entrypoint reads existing private material and publishes count metadata through the normal atomic source publisher:

```sh
node agent.mjs message-counts --source cursor
node agent.mjs message-counts --source codex
```

The command neither collects new history nor invokes a model. Codex material must match the published input fingerprint and private source-cache provenance. Cursor material must match the normalized inbox and verified private export reports, including their subagent session classifications. Unknown or mismatched evidence is left without a count. Original global application databases remain read-only.

`--sync` additionally synchronizes the selected source's already published data. After all selected local sources have been backfilled and synchronized, the selected source's maintenance command can use `--integrate --sync` to rebind the existing integrated version's count metadata and upload it. This is a metadata-only operation: it preserves prior project grouping, diary facts, anchors, coverage limitations and model receipts, and performs no new model review. Any non-count source change prevents that rebind and retains the previous integrated version. Normal push/refresh still follow their existing model workflows.

Other devices start publishing counts after updating the scripts and performing their next ordinary source update. Until then, their existing conversation counts remain visible with the star.

## Repair message-time anchors without a model

`node agent.mjs message-counts --source codex --anchors --integrate --sync` also rebuilds time anchors from the source's existing, fingerprint-matched private material. Run each local source separately before the final integration rebind. This maintenance path neither collects new history nor invokes a model, and preserves diary facts and processing receipts.

An anchor is the arithmetic mean of verified human user message timestamps in that project's 04:00 Beijing diary day. Assistant messages, tools and agent dispatches do not contribute. Each message has equal weight regardless of its length. The optional heartbeat uses the same message population; its local pulse heights and visible peaks do not define the anchor. Published anchors retain their full day fraction before cross-source aggregation. A view drawing an anchor applies only the minimum pixel margin needed to keep its marker inside the timeline track. Daily cards now cover their tracks directly without a separate anchor dot; this presentation does not change the published message-time metadata.
