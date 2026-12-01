# Interaction heartbeat

This optional feature adds a smooth wave behind each daily project bubble. Each verified human message contributes a Gaussian-shaped pulse centered at its real time within **04:00 Beijing time to 04:00 the next day**. Its peak height is `min(1, log1p(Unicode code points) / log1p(10000))`, scaled to 70% of the bubble's inner height. A fixed one-hour Gaussian bandwidth smooths nearby activity. At each time, Gaussian weights average the local pulse contributions (`sum(height * weight²) / sum(weight)`), preserving rounded peaks instead of piling dense messages into a flat ceiling. A lone message keeps its original peak scale; there is no per-bubble maximum normalization. The sampled wave uses shape-preserving cubic curves to avoid overshoot, stays below 70%, and returns to the baseline outside available activity.

The area between the curve and the bubble's bottom uses the project color, fading from 26% opacity near the upper edge to transparent at the baseline. A faint one-pixel curve defines the wave. The entire decoration stays behind text, clips within the rounded bubble, and does not receive pointer events. An opened bubble keeps the wave in its heading at the closed bubble's size, so the detail list below stays clear. Smoothing is presentation-only: existing message statistics, time boundaries, privacy rules, and synchronization formats are unchanged.

Published daily time anchors use the arithmetic mean of verified human user-message times across the whole diary day. Each eligible message has equal weight, independent of its character count. The optional heartbeat uses the same human text-message scope, but each pulse's height depends on text length: its peaks and the filled area's center of mass need not coincide with the published time anchor. Published means retain the full 04:00-to-04:00 scale. The current timeline places cards directly over their project tracks without a separate connection dot; this presentation does not change those time statistics.

## Agent controls

`heartbeatEnabled` is a shared boolean in the data repository's preferences. New diary initialization saves it as `true` by default, while preserving an existing saved choice. Ordinary reads of a missing legacy flag still mean `false`. Ask the agent to enable or disable the heartbeat, or use:

```text
node agent.mjs heartbeat-enable
node agent.mjs heartbeat-disable
node agent.mjs heartbeat-backfill --source codex
node agent.mjs heartbeat-backfill --source cursor
```

Enabling does not silently import history. Backfill reads authentic, already collected private native checkpoints and their provenance without collecting new records or calling a model. Full processing updates the local source's statistics after publication. Plain synchronization transfers existing statistics and never computes or invokes a model. Disabling hides strokes and stops calculation while retaining saved statistics.

In storage layout v2, the centralized integrator supplies normalized received records to the enabled publication hook; uploaders never compute or publish heartbeat data. `updateHeartbeat(config, {materials, incrementalRecords: true})` retains earlier observations after raw text is retired, replaces stable user-message IDs when a revision arrives, and removes an old pulse for an empty-text revision. Newly proven project assignments replace that message's previous placement. An incremental row is complete only when its verified observations reconcile with the exact count bound to the current published project, and its user-message coverage has no actual loss or unresolved timing/provenance warning. A caller can instead prove a complete day snapshot with `material.completeSnapshot: true`. Unchanged historical evidence keeps its previous validated coverage. Published statistics contain only hashed observation IDs, timestamps and character counts, never message text.

The default-enabled heartbeat participates in ordinary full processing after initialization. After the first setup opens the diary, its optional-feature follow-up explains this scope and reviews the saved choice. Accepting runs the declared onboarding initializer immediately: backfill available local checkpoints, synchronize preferences/statistics, and let the open page's normal feature polling display them. Missing checkpoints or remote-device statistics retain partial/unknown coverage. The returned full menu reflects the saved choice.

## Evidence and storage

Private material must match the public day's `input_hash`. Session references plus exact project identity bind each message to a public row; missing project identity is accepted only if that session has one unambiguous project owner. Human/agent classification comes from the native adapter's verified provenance. System wrappers, tool messages, and agent dispatch messages do not contribute. The cleaned body is counted as Unicode code points, with no text-based cross-source deduplication. Conflicting stable identities are omitted.

Only anonymous message hashes, UTC timestamps, character counts, coverage, and publication fingerprints enter `features/heartbeat/sources/<source-id>/<date>.json` in the data repository. Raw bodies and raw message/session IDs remain private. Each source writes only its own namespace. Synchronization validates exact allowlists and merges same-source dates by a monotonic change stamp. API reads validate fingerprints against the currently visible public source days before exposing statistics; stale metadata is never shown as current evidence.

Missing checkpoints, timestamps, provenance, or ambiguous membership produce `partial` or `unknown` coverage. Record-loss warnings affect their named project sessions, or the whole day when no session is known. Content-only diary warnings about non-text attachments or excluded assistant phases do not make verified human text-message timing incomplete; attachments themselves have no text-character pulse. In v2, an unknown account-wide history range or deferred assistant completion does not by itself mean user messages in the published uploaded-text scope are missing. Backlogs, truncation and unexplained coverage limits remain incomplete. The bubble's small hollow-circle marker means complete user-message coverage is not verified; it does not assert historical loss or indicate development on another device. A zero-message complete row requires authentic matched material; lack of material never becomes an exact zero. Backfill covers only records available on this installation; other devices must publish their own statistics.

For explicit v2 metadata repair, `node agent.mjs message-counts --anchors --integrate --sync` reconstructs the consumed raw prefix, applies the common injected-context filter, repairs counts/time means and enabled source-publication statistics, then rebinds the reviewed integration without a model. The v2 path requires `--integrate` before any write so source counts cannot leave the accepted diary inconsistent; `--sync` remains optional. Dates whose raw record count does not prove a complete retained snapshot are skipped rather than guessed. It preserves raw batch chains, diary facts, consumption receipts and human sidecars.

## Local demo

The descriptor's lazy `demo.initialize` hook loads `demo/seed.mjs` to write validated anonymous, simulated observations bound to the sandbox's published rows. The ordinary API and wave geometry render them; no raw conversation or real-history backfill is used. These statistics remain simulated even for VibeDays's authorized development excerpts. Keep this initializer compatible with heartbeat schema changes; see [the demo contract](../../docs/DEMO.md).

## Tests

```text
node --test features/heartbeat/tests/*.test.mjs
```

All implementation, browser assets, documentation, and feature tests are contained in this directory. There are no model prompts: this feature is entirely local computation.
