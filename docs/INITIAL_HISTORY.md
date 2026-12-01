# Initial history import

An endpoint's first upload can include genuine messages already present in its
selected local record root. It is no longer limited to messages written after
registration. Before allocating a new endpoint, the Agent asks through its
native choice interface:

> How much existing history should this endpoint import?
>
> - Last 7 days
> - Last 30 days
> - All available records

Use public values `7d`, `30d` and `all`. The user must submit a choice before
registration; do not silently pick a range, infer it from a model or treat a
preselected option as an answer. A submitted selection authorizes that range
without a second confirmation. Reuse the saved choice on configuration retry
and ordinary startup. If the host exposes no selector, use the compact
numbered fallback from [installation choices](INSTALLATION_CHOICES.md).

The selected 7-day or 30-day range is resolved once as the submitted time minus
7 or 30 times 24 hours, then saved as an absolute start with its selection time.
For 7/30 days, display the returned actual start to the user; describe `all`
as all available local records, not as proof of records since its internal
epoch sentinel. The start does not move forward on each scan or retry: an endpoint offline for longer than
seven days can still catch up from its original start. Registration time and
collection start have different meanings. `all` covers only genuine records
still available to this selected adapter/account/root, not deleted messages,
other accounts, unread attachments or fabricated historical conversations.

## Enroll a new endpoint

The Agent substitutes the user's chosen range and verified paths; novices do
not need to type JSON or flags. For example, after a submitted 7-day choice:

```text
node agent.mjs collector configure --repository YOUR_ACCOUNT/MyVibeDaysData --history 7d --register '{"platform":"ACTUAL_AGENT_KIND","recordRoot":"/ABSOLUTE/NATIVE/RECORD_ROOT"}' --set '{"enabled":true}'
node agent.mjs collector status
```

For a new main frontend, pass the same selected `--history 7d|30d|all` to
`setup create` or `setup join`. One selected installation and private diary are
reused; this does not create a model per record endpoint. A missing choice is
reported as a required decision rather than silently enrolling from now.
Explicit legacy `from-now` remains a compatibility selection, not the
ordinary new-user default.

Windows/macOS executes uploads under the native tray. Linux can perform the
finite skill `collector once` or use one background process started by the
user. History selection does not authorize the Agent to start Linux nohup.

## The same ongoing check on all operating systems

Linux, Windows and macOS use the same collector and saved endpoint scope.
The initial choice defines a fixed earliest eligible timestamp, not a history
job that disappears after the first successful round and not a moving
7/30-day window. Every ordinary round checks available native records within
that scope and uploads only newly discovered messages or genuine revisions.
This includes an old message that becomes readable later and an assistant
answer whose formal completion becomes provable later. Confirmed unchanged
records are deduplicated; a later round never expands the selected scope.

On Linux a finite skill upload and each round of the user-started watcher use
that same rule. On Windows/macOS the tray worker applies it at the saved
interval for both upload-only and organizing installations. No new choice or
manual import command is needed to catch up within an already saved scope.
Pause suspends this checking; Quit stops it. Restart keeps the same scope and
checkpoint. Availability of native records and the adapter's formal-answer
evidence still determine what can be recovered. macOS native bundle readiness
is reported separately in [desktop platform status](DESKTOP.md).

## Import history for an already registered endpoint

For an endpoint previously registered from now, ask the same three choices,
inspect `collector status` and use its returned endpoint ID:

```text
node agent.mjs collector import-history --source ACTUAL_ENDPOINT_ID --history 7d
```

This is a finite upload action. It validates the local endpoint/writer and
saves the submitted import intent under a short private history-state lock,
before requesting the tray worker or trying the uploader's device lease. A busy
worker or an offline retry therefore keeps the same selection time. It verifies
the actual remote head and reconciles upload acknowledgements before scanning
the expanded scope. Saved intent is not evidence of a completed upload. It preserves the
original baseline, endpoint ID, writer, accepted sequence/hash, known native
keys and pending batches. Older eligible records append through the ordinary
chain; already accepted unchanged records are not uploaded twice. Retrying the
same selected range retains its first selection time rather than opening a
moving window. A later wider choice can expand collection; a narrower choice
does not silently shrink established coverage or delete uploaded records.

Do not delete/re-enroll the endpoint, hand-edit generated metadata or lower a
checkpoint baseline to force an upload. The public action is also the route
for a zero-record endpoint whose first scan excluded the conversation just
before registration. On Windows/macOS the action uses the same tray worker and
Pause/Quit cancellation as ordinary upload. It does not initialize a model or
start a second watcher.

## Bounded completion and evidence

History uses existing privacy and storage bounds: genuine human prompts and
proven completed formal answers, deterministic redaction, bounded messages,
shards, upload commits and private outbox. Active or ambiguous assistant text
remains deferred; later completion evidence remains eligible within the saved
expanded scope. Source histories stay read-only.

A finite round can upload a bounded prefix and return `pending` / `has_more`.
Continue with later finite rounds or the already authorized owner; do not call
one accepted prefix a complete historical import. Preserve the fixed start,
queue and actual progress on interruption. Source-read errors remain incomplete
with safe diagnostics; a corrupt or unreadable source must not be reported as a
completed history import. Deferred answers outside the selected range do not
block that range. An older scan cannot mark a newly widened scope complete.
Empty results describe the selected
available input, not proof that an account has no other history. `collector
status` reports the selected scope, actual start and endpoint diagnostics.
Upload acceptance still does not mean that the central model generated a diary.

ChatGPT website acquisition remains separate and explicit. Selecting `all`
does not fetch the account automatically; it concerns eligible text genuinely
available in its local acquired records. Keep acquisition and upload scopes
distinct and report unavailable historical pages honestly.
