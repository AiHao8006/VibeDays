# Diary records, retention and storage maintenance

The v2 data repository separates sanitized raw text from central diary output and human actions. It remains one private repository on its shared `main` branch; GitHub stores data and version history without processing it. Public collector configuration rejects another branch rather than silently splitting the diary across branches.

```text
records/<endpoint>/       uploader-owned identity, head and single-day JSONL batches
published/sources/       centrally derived source facts
published/integrated/    reviewed project map and published diaries
published/bubble-edits.json  human corrections to summaries and individual items
published/manual-records.json  manual diaries, project names and deletion markers
published/consumption/   true consumption and resolved-prefix receipts
published/retention/     exact cleanup eligibility, deletion bridges and loss coverage
published/protocol.json  layout version, epoch, maintenance fence and capacity state
user-behavior/           other human decisions, preferences and appearance sidecars
unattributed/                 preserved unattributed historical material
features/<id>/           declared optional-feature data
```

Only each endpoint uploader writes its ordinary raw path. Main integration/frontend writes published, user-behavior, unknown and declared feature data. Main-only capacity/history maintenance has a separate reserved scope. Programmatic scope validation is not a GitHub directory ACL: ordinary repository credentials usually permit repository-wide access.

## Automated commit attribution

A temporary connection failure while updating the branch reference is reconciled by reading the current remote head. If the exact candidate commit is already the head, the write is accepted. If the head is still the original base, the same candidate may be retried up to three reference-update attempts, rechecking any integration reservation before each attempt. A changed head or an unreadable verification stops recovery and preserves pending work. Recovery never recreates the tree or commit, never force-pushes, and does not automatically replay failed commit-creation requests.

All automatic data commits use `VibeDays Sync <sync@vibedays.local>` as both author and committer by default. This covers repository initialization, conversation uploads and coverage updates, diary/user-data synchronization, integration reservations and renewals, retention, recovery and history maintenance. GitHub API writes specify both identities explicitly; local Git operations override inherited author/committer environment values within their child processes. Users keep their own normal GitHub authentication and repository permissions without changing global Git configuration or creating a bot account.

The generic `.local` email cannot be associated with a GitHub account, so these commits do not count toward a user's personal contribution graph. See [GitHub's contribution attribution rules](https://docs.github.com/en/account-and-profile/how-tos/contribution-settings/troubleshooting-missing-contributions). The repository still records commits and authenticated operations. This default applies after updating and restarting VibeDays on each device; older running versions keep their former behavior. It does not rewrite earlier commits, remove existing contribution counts, or change the identity of ordinary manual code commits.

## One-way migration

Inspect with `node agent.mjs migrate-records`; use `--apply` for the authorized layout repair. Follow the reported ownership requirements and stop/coordinate the native owner before applying. Migration preserves current readable diaries, project identities, human text/decisions, preferences and feature data. Unattributed old material is retained in the fallback area; a historical summary remains a summary rather than becoming invented original prompts.

Existing repository history is not rewritten by the layout move. The migration does not silently recollect every old conversation. Each newly registered endpoint requires the user’s explicit initial-history choice: last 7 days, last 30 days or all available records. Its selected absolute start stays fixed on retries and later new messages remain eligible. An already registered endpoint can explicitly widen its effective scope through `collector import-history`, retaining the original baseline, writer, accepted chain and known-message deduplication. Layout migration itself does not authorize this collection. See [initial history import](INITIAL_HISTORY.md). There is no ongoing compatibility promise for the obsolete per-source LLM publication pipeline. Existing local source/profile and writer claims remain evidence; new upload endpoint IDs are generated separately.

Device IDs and per-platform slot high-water marks persist locally. Moving the installation on the same machine preserves identity. A hashed native machine identity prevents copied private configuration from silently writing another device's endpoint; a new machine must be registered through the agent. Machine identifiers and their fingerprint are never uploaded.

## Bounded raw storage

Only human prompts and proven completed formal answers are eligible. Deterministic filtering masks credentials and random-looking strings before UTF-8 head/tail truncation at 64 KiB. Binary data, attachments, tools/reasoning/progress and private absolute project paths are excluded. Unknown/active formal state stays deferred with source-specific coverage; it is not filled by a model guess.

A shard is at most 1 MiB and contains one diary date. Record sequences and hash chains preserve endpoint continuity; native keys and revision/predecessor hashes identify an edit without counting it as another human message. A raw-record upload round transfers at most 8 MiB of new content. The private checkpoint/outbox is capped at 128 MiB; source caches are bounded and temporary native database copies are removed after collection. Hitting a limit stops that scope with a retained checkpoint rather than deleting unconfirmed work or growing without bound.

Upload acknowledgement advances only after the exact remote head confirms acceptance. Remote writer/head/sequence identity survives raw pruning. A lost acknowledgement is reconciled idempotently, and a copied/stale endpoint is not silently reset. The uploader uses the GitHub API without cloning all other endpoints.

## Ordinary 90-record-day cleanup

Each endpoint retains the newest 90 distinct diary dates that actually contain raw records. These dates can span much longer than 90 calendar days. The program does not maintain a second offline archive of every removed raw message.

The main process generates exact deletion eligibility after successful integration. The sidecar names the exact path, batch hash/sequence/content digest and the newest retained record-day set. The endpoint uploader checks that eligibility against real consumption, downloads/verifies the exact candidate batch, and deletes only its own eligible paths. A new late revision is a new sequence and is not authorized by an older path/hash receipt. Deletion and its own head cleanup-generation acknowledgement are committed together; normal integration never edits that endpoint's raw files.

Only a successfully visible matching integrated publication establishes consumption. Prepared source facts or failed inference do not. The bounded ledger records the true consumed prefix separately from the resolved prefix and explicit discarded ranges. For a batch at or below the resolved sequence, an actual publication receipt plus no overlap with discarded ranges establishes true consumption. Sparse unfinalized proofs remain until resolved; continuous deleted runs can collapse to exact chain-end bridges.

## Capacity and Git-history policy

`maintain-records` is the main-only entrypoint. The conservative repository budget is 1 GiB, with warning and pressure thresholds before the hard stop. The main process considers the current tree and reported repository/history size; a blocked capacity state pauses uploaders. This is a bounded policy, not a claim that arbitrary raw text can grow forever below GitHub limits.

Ordinary cleanup removes consumed old raw bodies. Under capacity pressure, the main process may remove already-consumed candidates first, then explicitly dispose of unprocessed raw material if required by the configured policy. Unprocessed disposal is not called consumed or silently treated as complete. Exact discarded sequence ranges and affected diary-day counts/reasons remain, and subsequent diaries expose partial coverage for those days. Published diaries and human decisions remain protected.

Deleting a current file does not remove its old Git objects. The main process alone performs the approved latest-tree history compaction policy, including the configured 30-day check/maintenance interval and capacity triggers. It first publishes a maintenance fence, preserves the complete retained current tree, and replaces history only with the exact expected remote-head lease. An intervening write prevents replacement. Uploaders perform no Git history rewrite or force-push. After an epoch change they verify their surviving writer/head/hash chain and resume automatically when it still matches; an unprovable mismatch requires an agent.

This storage policy deliberately does not retain every historical Git revision forever. It preserves current diaries, human data, retained raw records and compact evidence. Repository history maintenance is separate from raw retention and from latest-only diary-body publication retention.

## Published diaries, user actions and atomic sync

`published/sources/` and `published/integrated/` retain the latest complete usable publication, including all earlier diary dates in that publication. Updating a project/date does not erase other dates or another source's current facts. Content-addressed versions and an active pointer retain complete-candidate validation; they are not an unlimited duplicate archive of every prior body.

Human diary content lives in `published/bubble-edits.json` and `published/manual-records.json`, alongside generated source and integrated summaries. Their original stamps, baselines, tombstones and undo semantics remain authoritative. Other human decisions, preferences and appearance sidecars stay under `user-behavior/`. Readers continue accepting the former `user-behavior/bubble-edits.json` and `user-behavior/manual-records.json` locations; a successful synchronization moves those logical documents into `published/` after validation, preserving stamped records from both locations. New edits always use the canonical location.

Only these two exact `published/` files use the human three-way merge contract. Independent edits can merge against the actual shared baseline; conflicting changes to the same field remain pending with both variants preserved for review. Generated publication files retain their stricter publication-conflict handling. New summaries must preserve protected human content. Unknown feature settings/data survive disabled or absent modules.

Central synchronization pins one validated input, merges/stages all intended published and human changes, and advances the remote branch once for the complete candidate. Known Git blob identities reuse unchanged historical day bodies without retransmitting them. Larger publications prepare new immutable content in groups of at most seven diary dates or fifty changed conversation/metadata files. Encoded tree requests also have a conservative 6 MiB client wire budget; that is not a total-publication or GitHub commit limit. An individual document that exceeds the inline request budget uses a separate base64 blob request, retaining the 16 MiB decoded object safeguard. Duplicate new content is prepared once. Large object preparation runs before the final reservation-write serialization, allowing its heartbeat to renew throughout a slow upload. Already-stored day references do not count as new content dates: SHA-only overlays use up to 1,000 references within the wire budget, so a one-day increment across 156 existing days can remain one tree request. No intermediate tree becomes branch-visible. Cancellation, failed preparation, a competing head or a lost reservation leaves the branch unchanged, and a complete candidate still receives only one commit/ref update.

The transport follows GitHub's [Git tree API](https://docs.github.com/en/rest/git/trees): create immutable objects, then commit the complete tree and update its reference. GitHub's documented 100,000-entry / 7 MB recursive-tree limit concerns the GET response, not the combined content of a commit. Its [blob API](https://docs.github.com/en/rest/git/blobs) supports content-addressed file objects; the application object bound stays below GitHub's [100 MiB regular-file limit](https://docs.github.com/en/repositories/working-with-files/managing-large-files/about-large-files-on-github). A request/connection failure remains pending rather than treating prepared objects as an accepted publication.

Plain `sync` performs no inference. A push/refresh failure, conflict or accepted-but-unconfirmed transfer remains distinguishable from success. Existing valid diaries and pending local work remain recoverable. Resolve divergent branches in an agent, preserving both sides rather than forcing an arbitrary winner.
