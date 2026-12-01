# Milestone medals

This optional extension recognizes major, positive project breakthroughs and places a small gold medal before the project name in that day's bubble. New diary initialization saves `milestonesEnabled` as `true` by default, while preserving an existing saved choice. Ordinary reads still disable the feature when that shared preference is absent or false. There is no Web setting; ask the diary agent to enable or disable it.

When enabled, right-click an existing project/day bubble (or use its keyboard context menu) and choose **Add medal** or **Remove medal**. These actions save a manual choice immediately without a model call. Manual and automatic medals display the same gold icon without an explanation panel. Read-only viewers can see medals but cannot change them. Refresh and retry if another device or open page changes medals before the save.

## Agent operations

- `node agent.mjs milestones-enable` enables the feature. `milestones-disable` hides medals and pauses assessments while retaining saved data.
- Full `refresh` reviews published project results with the source's configured backend, model and reasoning effort. Plain `sync`, reading and viewing never invoke a model.
- `node agent.mjs milestones-backfill` explicitly assesses existing published history without regenerating source summaries. A current, valid integrated diary is required. Follow it with ordinary published-data synchronization to upload the saved assessments.
- Settings can also be changed through `settings --set '{"milestonesEnabled":true}'`. Verify a fresh settings read. Normal synchronization uploads the preference.

Default-enabled milestones participate in ordinary full refresh after initialization. After the first setup opens the diary, its optional-feature follow-up reviews the saved choice and explains that additional history backfill may call the configured model. Accepting immediately runs that backfill, synchronizes preferences/assessments, makes them available to the open page's normal polling, and returns the updated menu. Successful initialization checkpoints are retained across failures or interrupted uploads. The plain `milestones-enable` command still only saves the enable flag.

For a new diary with verified empty published input and no integration yet, this initializer returns `empty` without a model call or invented assessments. Existing published history still requires a current integration. This does not establish the empty source's first real model/publication chain.

## Evidence and storage

Only exact quotations from that day's published results can support an award. The model sees same-project results in date order, including earlier progress, blockers, plans and coverage boundaries. It must reject plans, routine commits, minor fixes, repeated achievements and unsupported acceptance. One project/day can receive at most one medal. The project/source user language determines the medal description.

Assessments run sequentially by project, at most 24 target days per model request. Earlier context is bounded by the existing prompt budget; omission is explicitly reported and cannot establish novelty. A single day exceeding the prompt budget fails without replacing a prior valid assessment. Both positive and negative decisions are cached by canonical project membership and the full published trajectory through that day. Evidence changes invalidate that day and later days. Unchanged evidence is reused.

Saving an automatic assessment waits up to 15 seconds for a short concurrent user-data commit, without repeating the model call. After obtaining the lock it checks the current enable flag, saved document and human-maintained dates again. Manual Web edits retain their immediate conflict behavior.

The model returns award decisions and reasons under the schema's fixed date keys. A positive decision includes its semantic title and evidence; a negative decision has no model-writable title or evidence, and the application supplies their empty values. Dates and trajectory fingerprints are also bound by the application, never copied or selected by the model. Application result or evidence validation failures allow at most three model attempts per batch. Retry feedback uses trusted validator fields and fits within the prompt budget, retaining the required dates and source evidence. A session response rejected by the provider's schema validator gets a fresh request. Each accepted receipt must match its actual prompt and generated target schema. Receipt, network and changed-input failures stop immediately. Exhausted attempts preserve existing assessments.

Public sidecars live at `features/milestones/<project-hash>.json` in the data repository. They contain project identity, dates, decisions, fingerprints, exact published-result citations, coverage and execution metadata. Full prompts, backend receipts and local review reports remain private under the installation's runtime directory. Real execution requires a validated receipt tied to the exact prompt/schema, configured backend/model/effort and source. Tests inject an explicitly synthetic provider and do not establish real model acceptance.

A newly saved manual choice uses schema version 3 and retains its original model assessments unchanged. Its separate `manual` array stores one versioned add/remove choice per date, with explicit `maintenance: {actor: "user", fields: ["medal"], operation: "add" | "remove"}` provenance and no model receipt or evidence claim. Legacy version 2 choices remain readable and protected. The model-free maintenance annotation command can add this provenance to those known human choices without changing their versions or the original assessment receipts.

Manual medal dates and manually maintained diary dates are excluded from both model targets and earlier model context. An exclusion makes the remaining trajectory context explicitly incomplete. The save boundary also refuses model replacements for a date that acquired a human choice while a model request was in flight. A removal remains saved so a future assessment or synchronization cannot silently restore it; a later manual add can restore the medal. The extension contributes human-owned project identities through the discovered maintenance contract, protecting choices from automatic project reassignment without freezing automatic diary content on other dates. Manual choices remain available when integration is missing or stale, while stale model awards stay hidden. Only an existing canonical project/day diary can receive a manual write.

Rejected application responses are saved before retry under the private runtime path `features/milestones/rejections/`, with the original result, validation field/index, required targets, attempt number, prompt/result hashes and receipt identity/hash. These reports are never published to the data repository. Module tests cover recovery after an invalid response, the three-attempt limit, old-data preservation, receipt binding and non-retry failures.

Missing or stale integration hides model medals. Unassessed or invalidated days are reported as partial; model failures preserve old sidecars, whose stale fingerprints prevent display. Disabling or uninstalling the extension retains settings and sidecars. Merge selects the newest model assessment and newest manual choice independently for each project/day, retaining other dates.

## Local demo

The descriptor's lazy `demo.initialize` hook loads `demo/seed.mjs` to create validated example medals as manual choices in the page's sandbox. It creates no model assessments or receipts. The ordinary read/save endpoints and context actions handle subsequent edits. Keep the initializer compatible with medal schema changes; see [the demo contract](../../docs/DEMO.md).

## Browser and development

The gold SVG is created by this module and remains local to the feature. Medals are noninteractive images labeled only “Medal” (or “奖章” in Chinese) for accessibility. Hovering, clicking or focusing the medal or its bubble never opens an explanation, and there is no native `title` tooltip or extra medal tab stop. Bubble decorations return cleanup callbacks so rerenders remove their nodes. The UI reads assessments and saves explicit manual choices; it never calls a model. Stored assessment titles, reasons and evidence remain unchanged.

`GET /api/milestones` returns `viewOnly`, a content revision, and effective marks labeled `source: model` or `source: manual`. The browser extension contributes gated `contextActions({date, project})` to the shared bubble menu. Its `POST /api/milestones` body is `{date, project_id, revision, awarded, title?, reason?}`. The service's standard origin, view-only and enable gates apply; the store rechecks preferences, validates the current canonical bubble and compares the revision under the shared user-data lock. A stale save returns 409 with the current public representation. Normal synchronization transfers manual choices through this module's existing data boundary.

All backend, browser code, styles, schema, model instructions, documentation and tests are under this directory. Shared code only discovers and hosts the declared extension capabilities. Run `node --test features/milestones/tests/*.test.mjs` from the scripts directory.
