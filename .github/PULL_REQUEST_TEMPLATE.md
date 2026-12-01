## User problem and resulting behavior

Describe the concrete user scenario before and after this change, its benefit, and any interaction, complexity or maintenance cost. Core fixes, capabilities and frontend contributions are welcome; product-direction review can still decline a technically correct change.

## Scope and ownership

- Owning feature, Agent, processing backend or core area:
- Shared files changed, why they are necessary, and affected existing consumers:

Keep optional-feature implementation, tests and documentation in `features/<id>/`, and Agent support in `agents/<kind>/`. Modules using existing contracts need no central list edit. Optional modules without substantial size, quality or security problems are generally accepted. A necessary shared contract change can be included in the same PR.

## Frontend evidence

For interface changes, include screenshots showing the changed interface. Before/after comparisons and the relevant languages and desktop/narrow widths are recommended. Use the local demo for public screenshots and state any cases not verified. For a change without interface effects, mark this section as not applicable.

## Validation

List the relevant checks actually run and remaining limits. For extension changes, include the ownership boundary check and the relevant module/contract tests. Distinguish synthetic tests from real collection, model execution, GitHub synchronization and rendered-browser acceptance. Do not include credentials, raw conversations or personal diary content.

**PR checks** runs automatically when this PR is opened or updated; native/build/installation changes add affected-platform checks. Full **Stable release** validation is dispatched by a maintainer for a fixed candidate. List the workflow links/results that actually apply to this commit and any unverified cases.

## Agent participation

- Participating Agent names (or “None”):
- Contribution scope and what the submitter reviewed:

Agent disclosure is recommended. Do not include private prompts, conversations or credentials; the submitter remains responsible for the change.
