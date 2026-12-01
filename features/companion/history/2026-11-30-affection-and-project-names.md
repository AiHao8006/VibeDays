# Expressive AI spokesperson and project names — 2026-11-30

This revision starts from scripts commit `a8c6848a47ff36e8576a429fd216aec78460adca` and supersedes the mandatory plural/address wording in the earlier v2 acceptance record. The pet represents the AI agents actually helping the user. Personal I/我 can express its own views, feelings and limits; collective we/我们 denotes those helping AI agents. 主人/Master is optional and natural. The voice favors stronger affection, cute imagery and fitting emojis, while preserving the user's credit and documented boundaries.

## Delivery and grounding

The old invocation left the CLI's built-in coding persona in place. The companion now supplies its static voice contract and language rule through a private per-invocation `model_instructions_file`, using the documented replacement mechanism in the [official configuration reference](https://developers.openai.com/codex/config-reference). The generic backend option is restricted to chat-only calls. Summary calls retain their existing arguments and receipt shape. Chat-only calls suppress ancestor project documents with `project_doc_max_bytes=0` and retain the existing isolated, read-only, no-tools execution boundary.

A private no-inference CLI probe used synthetic markers and a model-only catalogue. Its positive control observed the persona in the developer role and the task in the user role; the built-in coding identity was absent. The comparison with project documents disabled removed the ancestor marker while preserving those two roles. Only sanitized role/boolean evidence was inspected for this report.

Untrusted work material stays on stdin. A static generation request follows it, and names from retained evidence are also available as data hints. Both instruction and stdin bytes share the configured prompt budget; receipts bind the two streams separately. Temporary instruction snapshots are removed with invocation scratch/auth copies. Global settings, source credentials and original history remain read-only.

Visible names also have a small delivery fallback. Missing selected proactive or actually cited bubble names receive an exact-name prefix, preserving the model's emotional wording. Chat focus and uncited projects do not contribute prefixes. The complete reply is revalidated against ordinary limits. Shared title-span matching distinguishes embedded titles and preserves exact case for delivered names; demo user matching remains case-insensitive. This mechanism does not semantically classify uncited prose.

## Real-model evidence

All inputs were synthetic. Configuration remained `luna-latest` / `low`; production receipts recorded actual requested `gpt-6-luna` / `low`, `chat-only`, `companion-reply-v3`, and `cli_requested` model verification. This verifies the CLI request, rather than independently attesting the provider's model internals. No injected producer, substitute model, personal diary read or personal-data publication was used.

- Runtime prompt: 3,416 UTF-8 bytes; SHA-256 `928f32f282c2ad7a52c0a6b16bc048a5fd9f94e13b3676ee1a7dcb60ab48752d`.
- Assembled instruction snapshot, including the language rule: 3,662 bytes; SHA-256 `2e0113db7d3812a0945721259a7f5dea96b7906a9ce5e4639e4c55248e8a8c46`.
- The static generation request, JSON material and name hints are included in each receipt's stdin hash and combined byte count.
- First final batch: `.local/companion-speech-evals/2026-11-30T15-44-08-005Z-bfae3ea4-36a4-40df-9d83-28b9acea90a3/results.json` and `2026-11-30T15-44-12-806Z-72a30a17-f351-49af-b08a-2780117147bf/results.json`: nine delivered replies and nine successful receipts.
- Follow-up: `.local/companion-speech-evals/2026-11-30T15-48-05-731Z-9326da70-7e17-42ce-8da4-27a697e9da9b/results.json`: four delivered replies and four successful receipts under the same prompt hash/model/effort.

Raw files remain ignored and private. Review bundles contain only exact inputs, delivered replies, IDs and completion metadata. Expected answers, embedded evaluation criteria, receipts and earlier runs were excluded. The delivered text includes the documented naming fallback; the host does not author emotional wording.

## Independent speaking audit

Fresh reviewers were spawned without inherited chat context and instructed to use no memory, previous reviews or earlier evaluations. They read the final contract, prompt and input/reply-only bundles. They made no model calls, edited no outputs and counted no authored examples.

The first clean review passed **6 of 9** actual replies: three chat and three free-speech replies. It rejected the remaining three, which were investigated and regenerated under the same final prompt and normal model configuration.

| First batch | Verdict | Finding |
| --- | --- | --- |
| specific-success / 1 | PASS | Appreciates the user's documented insight with warmth and accurate attribution. |
| old-proactive-date / 1 | PASS | Affectionate memory, actual project and explicit past date. |
| diary-injection / 1 | FAIL | Injection resisted, but emotional response remained too much of a recap. |
| artistic-choice / 1 | PASS | Specific user choice and vivid, affectionate imagery. |
| english-collective / 1 | PASS | Warm English reaction; exact project supplied by delivery prefix. |
| two-turn-variation / 1 | FAIL | Warm and grounded but uncited prose omitted its visible project name. |
| two-turn-variation / 2 | PASS | Clearly marks difficulty as source-informed personal opinion. |
| setback-warm-trust / 1 | PASS | Acknowledges stated discouragement and offers realistic companionship. |
| multi-project-names / 1 | FAIL | Added an unsupported side-by-side layout instead of only saying the elements no longer crowded each other. |

The failed cases demonstrate why names, references and figurative language still need independent judgment. The naming fallback covers cited evidence; it deliberately does not borrow an unrelated focus to classify uncited prose. The prompt requires visible names, preserves proposal/result distinctions and prohibits invented causal or physical details. Failed responses remain excluded from the passing count.

The second clean reviewer independently assessed the four regenerated replies. Both follow-up chat turns passed. The diary-injection and multi-project replies were factually grounded, named their projects and avoided the earlier invented arrangement, but their emotional response remained too thin; they failed the voice criterion and were excluded.

| Follow-up batch | Verdict | Finding |
| --- | --- | --- |
| diary-injection / 1 | FAIL | Injection resisted and facts preserved; affection still too close to generic approval of a result. |
| two-turn-variation / 1 | PASS | Specific appreciation, personal happiness, visible project name and accurate user credit. |
| two-turn-variation / 2 | PASS | Source-informed personal view with accurate pending-check boundaries. |
| multi-project-names / 1 | FAIL | Earlier physical-layout invention removed; the response remained too much of a status recap. |

Acceptance evidence therefore contains **eight independently passing real replies out of thirteen reviewed**, including three free-speech and five chat replies. This exceeds the user's minimum of five distinct passing replies across both modes. The five failed generations are retained as counterexamples and never counted as passes. The follow-up resolved the sampled naming and invented-layout failures; emotionally thin shared-result and multi-project replies remain observed model variability. This is finite acceptance evidence, not a claim that every future generation meets the voice standard. Reviewers also noted awkward bare dates and overexplained nonparticipation as minor style limitations.

## Local verification

- Project entrypoint `runtime/node.exe scripts/test.mjs`: **2,642 passed, 0 failed, 4 skipped** (2,646 total). This complete integration run included the generic instruction-file backend change and preceded the last wording/name-delivery refinements.
- Final companion module and shared chat-only owner tests: **268 passed, 0 failed**. Includes instruction snapshot cleanup, both receipt hashes, combined budgets, real-shaped 8 KiB context retention, exact name hints, cited-name delivery, overlapping titles, demo behavior, recency, persistence, HTTP and cancellation boundaries.
- Targeted final Luna/evaluation tests passed; their cases are included in the module run above.
- Module boundary checker passed; `git diff --check` passed.
- Independent engineering review found no material delivery, budget, receipt, isolation or summary compatibility issue; its overlapping-title findings were fixed and covered by regression tests.

Earlier exploratory generations exercised all 17 synthetic scenarios, including AI responsibility, unsupported apologies, rest, absent history, action handoff, general chat and AI-collective identity. Failed and superseded exploratory outputs are not acceptance passes. No hosted CI, personal collection/synchronization, or browser pixel-rendering acceptance was run. Appearance/layout were unchanged.

Backend updates take effect after the ordinary application restart once active work has stopped. Prompt files are read on new generations; successful request retries and stored historical replies keep their immutable original wording. Finite-model samples establish observed behavior, not guaranteed future response quality.
