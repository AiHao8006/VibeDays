# Sync speech and empty reply interaction — 2026-11-10

Opening the reply editor previously aborted an automatic remark already being
generated. An empty editor without a conversation also reported itself as an
active chat indefinitely, preventing a subsequent synchronization remark. Blank
glass admitted dragging but had no tap action to close that editor.

The editor now preserves an in-flight automatic remark. An empty editor with no
conversation permits the next remark; drafts and existing open conversations
retain priority. Typing cancels automatic generation and discards late output.
Forced presence updates coalesce behind an in-flight heartbeat, so the latest
draft state reaches the service. Tapping blank glass closes an empty editor after
pointer capture, while completed drags and nonempty drafts keep it open.

Validation:

- Three new reproduction scenarios failed on the previous implementation and
  passed after the change: an empty editor followed by synchronization, clicking
  during automatic generation, and blank-glass tap versus drag/draft behavior.
- Additional regressions cover typing during a pending presence request and
  discarding an automatic answer after drafting begins.
- `node --test features/companion/tests/*.test.mjs`: 146 passed, 0 failed.
- `node scripts/test.mjs`: 1,815 tests, 1,814 passed, 0 failed, 1 platform skip.
  This includes the shared module, workflow, synchronization and demo contracts.
- The running ordinary service returned the updated frontend file byte-for-byte
  and reported the existing Luna/low companion configuration ready. This is a
  read-only serving/readiness check, not a real inference test. Existing pages
  need a reload to load the updated browser module; no backend restart is needed
  for these frontend-only changes.
- Rendered Windows browser acceptance could not run: Computer Use stopped
  because it could not reliably determine the current browser URL. No current
  screenshot, mouse/touch browser acceptance or real-model result is claimed.
- Hosted CI was not requested and was not dispatched.

The change does not make a failed or pending diary workflow a successful speech
event. Automatic remarks still require the existing successful synchronization,
visibility, ownership and evidence checks.
