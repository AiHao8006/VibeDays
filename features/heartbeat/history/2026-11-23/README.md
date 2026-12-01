# User-message coverage correction

Loaded native skill envelopes were counted as human prompts. Incremental
heartbeat updates also remained partial even when every published human
observation was present. The shared body filter now excludes injected skill
instructions from collection, counts, time means and heartbeat observations.
Coverage can become complete through a verified full raw snapshot or an exact
reconciliation with the current published count. Actual loss, unresolved timing,
ambiguous ownership, missing provenance, stale fingerprints and backlogs retain
the incomplete marker. Its tooltip no longer asserts historical loss.

The explicit metadata repair reconstructs only the consumed sequence prefix,
keeps the latest native revision, preserves facts and human sidecars, and reuses
the reviewed integration only after validating every original source digest.
It retains a private restart checkpoint before publishing metadata. Provider
native project identities participate in the same source digest as integration.

## Browser evidence

These screenshots use the frozen `local-demo-v2` corpus and simulated statistics.
They contain no additional personal diary data. Playwright rendered the real
application in headless Microsoft Edge without controlling the user's desktop.
Both locales at 1280 px and 390 px passed viewport-width, tooltip/accessibility
copy and page-error checks. Complete and incomplete sample rows remain distinct.
See [the machine-readable checks](browser-checks.json).

The Windows project test entrypoint completed with 2,239 passes, two platform
skips and no failures (2,241 total). Final focused repair/native-identity
regressions passed, and the module boundary checker passed. Hosted CI and live
model calls were not part of this maintenance validation.

- [Chinese desktop](coverage-zh-1280.png)
- [Chinese narrow layout](coverage-zh-390.png)
- [English desktop](coverage-en-1280.png)
- [English narrow layout](coverage-en-390.png)

Synthetic regression tests additionally cover mixed skill/request bodies,
retained native cache filtering, exact-zero versus unknown counts, revisions,
unpublished messages, interrupted repair, a forged baseline, missing raw input,
assistant-only coverage warnings and genuine loss. Local acceptance does not
establish another device's collection or a hosted CI result.
