# Extend VibeDays

Use this guide after [CONTRIBUTING.md](CONTRIBUTING.md) and the [architecture map](ARCHITECTURE.md#directory-map). It describes the installed extension contracts; it does not authorize personal-history collection, model execution, synchronization or publication.

## Keep one contribution together

| Contribution | Owning path | Read next |
| --- | --- | --- |
| Optional feature | `features/<id>/` | That feature's `README.md` and `index.mjs` |
| Support for an Agent, including Agents beyond Codex/Cursor | `agents/<kind>/` | That adapter's `README.md` and `index.mjs` |
| Optional visual scheme | `visual-schemes/<id>/` | [Visual scheme contract](#add-a-visual-scheme) |
| Executable model backend | `processing/backends/<id>/` | [Processing guide](../processing/README.md) |
| New capability needed by several modules | Its smallest shared contract | Existing consumers and shared contract tests |

Keep implementation, normalization, prompts, schemas, assets, fixtures, tests, instructions and historical evidence in the owning directory. A feature may have `backend/`, `web/`, `demo/`, `schemas/`, `tests/` and `history/`; an Agent keeps its collector, export/import logic and wrappers alongside its descriptor. Shared guides and skills provide discovery, routing and links to those instructions.

Feature and Agent modules are discovered from sibling `index.mjs` default exports by [shared/discovery.mjs](../shared/discovery.mjs), through [core/extensions.mjs](../core/extensions.mjs). Descriptors use a unique `id`, `contractVersion: 1` and nonconflicting aliases. Use the same ID for the owning directory. Installed modules are trusted local code; a diary or model response cannot install one. Do not put private runtime state in a module directory.

No central module or test list needs editing for a module using existing contracts. If an existing hook cannot express the requested capability, explain the missing contract in the contribution, add the smallest generic interface and compatibility checks, and keep its business implementation in the module. A shared `if (feature.id === '...')` or framework-specific dispatch branch does not provide that boundary.

Core bug fixes, capabilities and frontend contributions are welcome; these module boundaries do not prohibit shared-code changes or require a separate PR. Core changes, especially frontend changes, may be declined if they do not fit the owner's product direction. Explain their necessity through concrete user scenarios, benefits and costs. Frontend PRs must show screenshots of the changed interface; before/after comparisons, relevant languages and widths, and a clear account of the verified scope help review. Advance permission is not required to propose the work. Optional modules respecting their boundary will generally be accepted unless they have substantial problems such as excessive code growth, evident quality issues or security concerns. See [the core/frontend review guidance](CONTRIBUTING.md#core-and-frontend-contributions).

Agent adapters may implement `integrationProjectIdentity(project, {source})` to return a stable provider-qualified native project identity from genuine metadata, for legacy and current packets alike. The shared reader keeps this positive match evidence separate from exclusive logical project IDs: equality requires continuity, but different native IDs do not themselves prohibit a semantic merge. Identity validation and human-maintenance continuation consume this evidence while retaining explicit logical/repository conflicts and user separations. Adapters must not infer identities from names or conversation topics.

The optional `prepareRecordRegistration(config, registration, {now})` hook runs only for a new endpoint, under the configuration lock and before allocation. An adapter may inherit a verified existing account's last successful acquisition cutoff for explicit legacy from-now enrollment. A submitted initial-history range takes precedence for upload eligibility; acquisition remains a separate operation. It must validate source/writer/root/account bindings and preserve fresh-account enrollment and retry immutability. No collection, network, model work or credential mutation belongs in either hook.

## Add a visual scheme

Create `visual-schemes/<id>/` with a lowercase ID using letters, numbers and hyphens. Include these files:

- `manifest.json` with localized display names, for example `{"name":{"en":"Sticky Notes","zh":"便签"}}`.
- `style.css` with presentation rules scoped to `:root[data-visual-scheme="<id>"]`. Start from the shared presentation tokens and existing DOM.
- `preview.webp` with a real 960 × 600 screenshot from the local demo. Use the same timeline state as the other previews so the appearance is easy to compare. Keep scheme instructions, tests and review evidence with the scheme.

The service discovers schemes at startup. The bundled Classic scheme supplies the default appearance and the fallback when a saved scheme is absent. A compatible scheme needs only its own directory. The browser loads the selected stylesheet, and the shared preference preserves the saved ID if another installation lacks that directory.

A scheme can change colors, outlines, surface textures, corners, shadows, and the finish of arrows and connectors. Preserve element positions and dimensions, typographic metrics and wrapping, reading order, visible text, button inventory, accessibility states, and interaction. Keep styles local and use empty decorative pseudo-elements or CSS gradients. Descriptive copy, buttons, navigation, layout and behavior belong to shared product code. A proposal for those changes must explain a concrete user scenario and experience improvement, include screenshots where applicable, and state up front that it may be declined under the owner's product direction.

Check the actual timeline at desktop and narrow widths in both interface languages. Compare card and connector geometry, text and controls between schemes, test switching back and forth, and test the default with the optional directory absent. Exercise the chooser and the active scheme with existing features enabled. Recreate previews from the local demo after a material visual change.

The bundled schemes use `node scripts/capture-visual-schemes.mjs` for browser acceptance with Playwright. It reads the installed catalogue and compares every optional scheme with Classic in both languages at desktop and narrow widths. Add `--write-previews` and install Sharp to refresh the screenshots; this rewrites every installed preview, so keep only the previews you intend to change. The script writes review images to `.local/visual-schemes-qa/`. `AIDIARY_PLAYWRIGHT_MODULE` and `AIDIARY_SHARP_MODULE` can point to installed modules, and `AIDIARY_BROWSER_CHANNEL` selects an installed browser channel. Browser-free scheme checks live in `visual-schemes/<id>/tests/` and run with `node scripts/test-frontend.mjs --filter=visual-schemes/`.

## Add an optional feature

This installable descriptor adds only settings and menu commands. Put it in `features/sample/index.mjs` with its own `README.md`; add business hooks only when needed:

```js
export default {
  id: 'sample',
  contractVersion: 1,
  documentation: new URL('./README.md', import.meta.url),
  distribution: { defaultIncluded: false },
  enabledSetting: 'sampleEnabled',
  settings: {
    sampleEnabled: { scope: 'shared', type: 'boolean', default: false },
  },
  menu: ({ locale, settings }) => [{
    name: locale === 'zh'
      ? (settings.sampleEnabled ? '关闭示例功能' : '开启示例功能')
      : (settings.sampleEnabled ? 'Disable sample feature' : 'Enable sample feature'),
    action: settings.sampleEnabled ? 'sample-disable' : 'sample-enable',
    description: locale === 'zh' ? '示例功能的开关。' : 'Toggle the sample feature.',
  }],
  commands: {
    'sample-enable': { settingPatch: { sampleEnabled: true } },
    'sample-disable': { settingPatch: { sampleEnabled: false } },
  },
};
```

Missing saved enable settings read as off. Declare the switch as a shared boolean with `default: false`; `initialDefault` is a separate initialization choice when no saved value exists. It does not change missing-setting reads. Keep descriptor metadata independent of business imports. A hook should use `await import('./backend/...mjs')` inside its body, after the host's persisted enable check. Model prompts and execution modules follow the same gate. Settings and saved-data validation may remain available while disabled; they must not trigger processing.

| Capability | Descriptor fields / signature | Host and reference |
| --- | --- | --- |
| Settings and menu | `settings`, `enabledSetting`, `documentation`, `menu({locale, settings})`, `commands` | [app/modules.mjs](../app/modules.mjs), [app/agent.mjs](../app/agent.mjs); an installed example is `features/heartbeat/index.mjs`. |
| Private configuration | `privateConfiguration: {documentation, describe(config), validate(settings), apply(config, settings)}` | [Unified configuration host](../app/configuration.mjs). The module owns field metadata, defaults, validation and private storage; the host discovers these options without feature-name branches. |
| Command execution | `commands[name].run({config, options, onProgress})`, `write`, optional `settingPatch` / `aliases` | [app/commands-agent.mjs](../app/commands-agent.mjs). Use the enable gate; `allowWhenDisabled` is for an explicit maintenance need. |
| HTTP | `http: [{method, path, write, handler, status, backgroundWork?, ...}]`; `handler({config, url, body, signal})` | [app/server.mjs](../app/server.mjs). The host applies origin, view-only, enable and cancellation boundaries. Mark model/network background work with `backgroundWork: true` so total Pause and Quit cancel it and paused requests return `SERVICE_PAUSED`. Ordinary local edits can remain available. Use `invalidatesPublication: false` for a write that cannot change the timeline; normal write checks still apply. |
| Browser resources | `assets: [{path, file: URL, type}]` or asynchronous `assets(config)` returning that array; `browser: {id, module, styles}` | [app/server.mjs](../app/server.mjs) resolves installed asset metadata once at service startup. An asset hook may discover data-only resource directories while disabled, without initializing feature work or loading model code/prompts. Existing static arrays remain supported. [web/extensions.js](../web/extensions.js) loads the entry exporting `mount(host)`; optional lifecycle methods are defined by this host. |
| Local demo | `demo.initialize({config, packets, catalog, today, locale, activity})`, optional `demo.defaultEnabled` | [Demo contract](DEMO.md#runtime-and-extension-contract). Keep seeds and validators inside the feature; a browser feature needs demo support. |
| After source publication | `afterSourcePublication({config, publication, dependencies, onProgress})` | [core/workflow.mjs](../core/workflow.mjs); optional stage/result metadata stays in the descriptor. |
| After integration | `afterIntegration({config, input, integrated, dependencies, onProgress, stage})` | [core/workflow.mjs](../core/workflow.mjs); an installed example is `features/todo/index.mjs`. |
| After a readable diary publication | `afterDiaryPublication({config, event})` | [core/extensions.mjs](../core/extensions.mjs). V2 raw upload is not a diary-publication event. Central publication reports genuinely changed readable diary dates. Queue independent work and return promptly; deduplicate `event.id`. Today-specific behavior checks the published diary date, not just synchronization success. `publishedAt` is local availability, not upload success; observers cannot reverse publication. |
| After a successful logical transfer | `afterSynchronization({config, event})` | [core/extensions.mjs](../core/extensions.mjs). Observer failure cannot reverse the completed transfer. |
| Shared data | `userDataSync: {match, load, ownsSource?}`; loaded module exports `list(config, root)`, `validate(file, document)`, `merge(file, first, second)` | [core/user-data-sync.mjs](../core/user-data-sync.mjs), [core/feature-data.mjs](../core/feature-data.mjs). New data uses `features/<id>/`; declare `legacyDataRoots` only for real compatibility. |
| Human maintenance and history | `userMaintenance.read/annotate`, `historyAnnotations` | [core/user-maintenance.mjs](../core/user-maintenance.mjs), [core/history.mjs](../core/history.mjs). Read/annotate saved choices without loading model work. |

Do not claim another feature's data or another source's publication through a broad matcher. Source-owned feature data declares `ownsSource(relative, sourceId)`. Disabling or uninstalling a feature retains unknown settings, change stamps and saved data; it does not convert them into executable settings.

`privateConfiguration.describe(config)` returns `{settings, fields, file, restart_required?}`. Prefer a keyed `fields` object mapping each known setting name to its type, default, help and applicable constraints; the host uses declared field names to distinguish executable settings from preserved unknown content. `validate(settings)` returns normalized settings, and `apply(config, settings, {expected, assertContext} = {})` returns the actual changed/restart result. Inside the module's configuration write lock, call the host's optional `assertContext()` before any write, then compare expected values and reject conflicting concurrent edits while allowing an already-persisted desired value for idempotent retries. This keeps binding checks and mutation under the same ownership lock. Hooks may be asynchronous; these callbacks are trusted host functions, never code loaded from the document.

Keep describe/validate lightweight: configuration can be inspected while a feature is disabled, so those hooks must not load prompts, execute a backend or initialize feature data. Store private fields under a source-private runtime path rather than the module's tracked directory or public preferences. The settings and catalogue are merged by the generic host. Preserve unknown wrapper/setting fields, explicit false/null/zero choices and absent-module content; reject an unsupported future schema without overwriting it. Apply only validated requested settings, preserve idempotency and accurately state when new requests or a restart see them. Public/shared switches remain in `settings` with existing ownership and version stamps; a private model field must not silently become synchronized. See [private configuration](PRIVATE_CONFIGURATION.md) for export/baseline/conflict semantics.

Browser modules use the provided `host.fetch`, `host.api`, `host.read`, `host.sessionStorage` and `host.localStorage`, alongside the lifecycle in [web/extensions.js](../web/extensions.js). [web/app.js](../web/app.js) assembles the current host. This keeps ordinary and demo pages on the same application path with isolated session storage. Keep styles and images inside the feature, consume shared presentation tokens where appropriate, and test desktop/narrow layouts in both interface languages when changing the UI. The optional `host.initialConfiguration` promise resolves once all initially enabled modules have finished configuration; a floating view may then sample geometry on the next animation frame, after the host reflow. Do not await this promise inside `configure`, which must finish before it can resolve. Later preference polls do not replace or repeat this one-time signal; DOM-free hosts may omit it.

`mount(host)` returns an object. The host calls optional `configure(settings, date)`, `poll(date)`, `flushEdits(options)`, `afterUndo(result)`, `languageChanged()`, `refresh()`, `dismiss()` and `dispose()` methods. Decorations use `decorateBubble(context)` and may return a cleanup function; appended sections use `height(context)` and `position({top, width, context})`. Context actions, target handling, anchor normalization and status labels are additional optional methods in the host. `host.fetch(url, options)` returns a Response, `host.api(url)` returns parsed JSON after status validation, and `host.read(url, {timeoutMs, code})` returns `{response, result, elapsed_ms}`. Use each facility according to its actual return shape.

## Add an Agent adapter

Create `agents/<kind>/index.mjs`, its README, collection/normalization modules and tests. Read the [genuine-export adapter](../agents/imported/README.md) for a fallback and the [ChatGPT adapter](../agents/chatgpt/README.md) for a manual acquisition bridge. Using genuine exports does not establish native collection or full account coverage. A new framework's special parsing and commands belong in its own sibling directory.

| Capability | Actual descriptor fields / result | Consumer |
| --- | --- | --- |
| Identity and defaults | `id`, `contractVersion`, optional `aliases`, `recordAdapter`, `sourcePrefix`, `defaultPort`, `defaultLabel`, `incrementalCollector` | [core/extensions.mjs](../core/extensions.mjs), [core/common.mjs](../core/common.mjs) |
| V2 native configuration | Optional `recordsConfig(config, {endpoint, originalRuntime})` returns native path/config overrides | [core/records/collector.mjs](../core/records/collector.mjs). Translate the explicitly registered root/profile without model work or a writable global configuration load. Keep native path conventions in the adapter. Do not change generated endpoint/writer identity or enroll a new source implicitly. |
| V2 model-free collection | `collectRecords(config, {baselineAt, maximumBytes, transform, signal, onProgress})` returns `{messages, coverage}` | [core/records/collector.mjs](../core/records/collector.mjs). Messages have stable native `id`, `sessionId` (or `session_id`), a genuine timestamp, user/assistant role, text and optional project ID/name/repository evidence. Prove formal assistant state from native metadata; defer unattributed/active answers and report exact scoped counts. Exclude progress, reasoning, tools, injection, subagent dispatch and attachments. The shared `transform` performs upload privacy/size policy; preserve the original native key across revisions. No LLM, diary publication, remote acquisition or other endpoint writes. |
| Enrollment | `collectorOptions(kind, options, environment, existing)`, optional `profileFields`, `configFields`, `afterConfigure` | [app/onboarding.mjs](../app/onboarding.mjs), [core/common.mjs](../core/common.mjs). Reuse the bound endpoint/source/writer on retry. |
| Legacy snapshot collection | `collect(config, context)` returns the legacy normalized snapshot | Migration validation and isolated legacy fixtures. Preserve authentic IDs/dates/coverage, but implement the new v2 uploader through `collectRecords`; a legacy snapshot may include commentary or have discarded final-state evidence. |
| Legacy packet preparation | `prepareLocalPacket(config, context)` returns `{packet, expectedInputHash}` | Historical packet validation/fixtures, not the v2 upload path. It can call a model and must never be substituted for model-free collection. Central v2 source facts are generated from uploaded raw records. |
| Explicit conversation actions | `menu({locale})`, `conversationCommands[name]: {run, aliases?, options?, flags?}`; `run({scriptsRoot, args, options, onProgress, dependencies})` | [app/modules.mjs](../app/modules.mjs), [app/commands-agent.mjs](../app/commands-agent.mjs). Commands are available before a default profile exists; flags must be declared in `options`. |
| Legacy local activity probe | Optional `hasNewLocalRecords(config, {since, until})` returns a boolean | Legacy contexts only. V2 central scheduling checks shared remote input, so another device's new records are not hidden by lack of local activity. The independent uploader scans explicitly registered endpoints without a model. |
| Evidence and diagnostics | Optional `inputFingerprint`, `publicationReceipts`, `getStatus`, `health`, `errorGuidance`, `readUserCountMaterials` | Existing adapter descriptors and their callers. Include only capabilities the adapter can support truthfully. |
| Collection continuation | Optional `sourceCollectionCheckpoint(config)` returns `{ endpoint_sha256, through }` or null | [Source packets](../core/source-packet.mjs) store a matching logical endpoint digest and UTC timestamp in the source's publication marker. The adapter owns selection and validation of its private collection window. |

Preserve core menu actions 1–7. Feature actions precede Agent actions, then management actions; Agent action numbers are assigned by the host. Do not reserve a new central number. Unknown commands must fail without starting refresh or reading a default source. An explicit enrollment/acquisition command must remain separate from ordinary startup, tray actions and timers.

Source kind identifies the actual record endpoint. A processing backend identifies the executable central model producer; selecting one does not change source kind. Agent-specific schema, export/import validation, formal-state evidence, instructions, fixtures and limitations remain in `agents/<kind>/`. Use programmatic endpoint registration and shared locks/uploaders; never construct identities or edit a remote head to bypass the sequence/writer checks. Source upload owns only its registered raw path. Central processing owns published output; human decisions retain their stamped user-behavior sidecars.

An adapter can return `deferred_records: [{id, session_id?, timestamp, reason}]` beside messages, with fixed reason `final_state_unknown` or `unfinished` and no deferred body. The uploader includes only post-baseline dated evidence in bounded endpoint metadata, publishes changes even without new accepted text, and exposes scoped partial coverage to central readers. Do not manufacture a timestamp for an undated message; source-scoped limitations remain distinct. Stable native keys permit a later completed formal reply to enter once. Native temporary database copies must be removed after each scan, and private caches/exports need explicit bounds rather than hourly unbounded snapshots.

## Add a processing backend

Keep executable integration and its tests in `processing/backends/<id>/`, using the descriptor and receipt contract in the [processing guide](../processing/README.md). Backend discovery is automatic; supported backend/model/effort/speed combinations are deliberately validated in shared processing configuration, with operation-specific validation in their consumers. A new combination therefore also needs the smallest explicit configuration/evidence-contract update and compatibility checks. Discovery alone does not authorize arbitrary models, bypass model validation or change legacy source defaults. Keep existing selections, receipts and producer claims compatible; never substitute another backend or model after failure.

## Verify without personal data

Use Node.js 24+ from a development checkout. `node scripts/test.mjs --list` lists discovered checks without running the suite. Runtime candidates omit tests and historical evidence and are not development checkouts.

| Changed boundary | Relevant checks |
| --- | --- |
| One module's behavior | `node --test features/<id>/tests/*.test.mjs` or `node --test agents/<kind>/tests/*.test.mjs` |
| Literal ownership references and descriptor static imports/re-exports/`require` | `node scripts/check-boundaries.mjs` or `node --test tests/module-boundaries.test.mjs` |
| Shared import/discovery boundaries | `node --test tests/architecture.test.mjs` |
| Feature settings, commands, HTTP/assets and data ownership | `node --test tests/feature-contract.test.mjs tests/feature-compat.test.mjs` |
| Agent setup, packet preparation, command conflict and pre-profile dispatch | `node --test tests/agent-contract.test.mjs tests/agent-conversation-contract.test.mjs` |
| Shared demo transport, isolation and seed contracts | Relevant `tests/demo-*.test.mjs` and the owning feature's demo checks |
| Runtime inclusion and document/import closure | `node --test tests/release-prepare.test.mjs` |
| Complete project check | `node scripts/test.mjs` (`npm test` is equivalent when available) |

These checks use synthetic records and isolated project-local state, including local Git fixtures where needed. They do not establish real collection, inference, upload or browser rendering. Keep fixtures, raw messages, tokens, model requests/results and diagnostics out of the published diary and tracked source. The reviewed demo corpus has a documented limited real-content exception; routine tests and startup do not authorize expanding it or reading personal history.

The static boundary checker is an ownership aid, not a security sandbox. It catches literal shared-to-implementation and cross-owner references, plus descriptor static imports, re-exports and `require`, with explicit compatibility facade exceptions. It does not prove computed paths, business-name branches or enable gates correct. A top-level dynamic `import()` can still load business code eagerly and needs manual review. Review these cases and exercise the relevant behavioral tests.

For model work, retain the actual configured backend, model, effort, speed and receipt evidence; do not substitute a successful fixture. For browser changes, verify both languages and widths through the real local demo when authorized, including reload reset and untouched personal storage. A successful HTTP/DOM test is distinct from a rendered-browser check.

## Review an extension change

- Inspect `git diff --name-only` and the diff before merging. Feature/Agent implementations, including tests and documentation, stay under their owner. Explain shared contract changes, affected existing consumers and compatibility checks. Core bug fixes and capabilities may also change shared files; explain their necessity through the user experience.
- Confirm a module using existing contracts adds no central module/test list, hardcoded feature/framework branch, or shared skill business procedure. Keep public root commands and the stable skill discovery path working.
- For core changes, describe a concrete user scenario before and after, the benefits and the costs. Frontend PRs must include screenshots of the changed interface; before/after comparisons and relevant languages and widths are recommended. State the verified scope. Product-direction review can still decline a technically correct change.
- Check default-off behavior, lazy execution/prompts, unknown settings/data retention, source ownership, disabled/view-only HTTP behavior and command conflicts at the affected boundary.
- Keep the current UI and processing behavior unchanged during structural/documentation-only work. Report any deliberate behavior or format change explicitly and verify demo compatibility.
- State checks actually run and any gaps. A historical report is not evidence for the current diff; HTTP, real model, browser and GitHub acceptance are separate evidence.
- Private features omit `distribution.defaultIncluded` or keep it `false`; an explicit `true` opts into default runtime candidates. Local candidate preparation and an explicit private-feature selection do not publish anything. [Release preparation](CONTRIBUTING.md#prepare-a-runtime-candidate) checks import/document closure and excludes private runtime, tests, fixtures and history.
- Code maintenance does not authorize a live diary refresh/sync, code push, release publication or repository visibility change. Carry out only the separately authorized delivery steps.
