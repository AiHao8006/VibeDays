# Contributing to VibeDays

This guide is for changing the scripts. For user setup and daily operations, start with [the Agent entry guide](AGENT_START.md), then [ONBOARDING.md](ONBOARDING.md) or [USAGE.md](USAGE.md).

## First development task

1. Read the repository's [AGENTS.md](../AGENTS.md) and the [architecture directory map](ARCHITECTURE.md#directory-map). Identify the owning layer before changing files.
2. For an optional feature, Agent or visual scheme, read [EXTENDING.md](EXTENDING.md), then the module's own documentation. Verify against the current checkout.
3. Check the working tree with `git status --short` and inspect the relevant diff. Preserve unrelated work and the existing scripts/data repository boundary.
4. Work in a development checkout. Discover checks with `node scripts/test.mjs --list` and `node scripts/test-frontend.mjs --list`, run the relevant module and shared contract checks, then use the project test entrypoint. Keep any live-data or model acceptance separate and explicitly authorized.

Keep feature implementations in `features/<id>/`, Agent adapters in `agents/<kind>/`, and visual schemes in `visual-schemes/<id>/`. This includes each module's code, schemas, prompts, assets, tests, instructions and historical evidence as applicable. A module using the existing contracts needs no central list change. When a host capability is missing, explain the minimal generic contract change and its compatibility checks in the same contribution. See the [review checklist](EXTENDING.md#review-an-extension-change).

## Core and frontend contributions

We welcome core bug fixes, new capabilities and frontend work. Advance permission is not required to propose a contribution, and a change spanning an extension and a necessary shared contract does not have to be split into separate PRs.

Core changes, particularly frontend changes, are reviewed against the owner's product direction and may be declined even when technically correct. Explain why the change is necessary from the user's experience: describe a concrete scenario before and after, the benefit, and any interaction, complexity or maintenance cost. Passing checks helps establish correctness; it does not establish product fit.

Frontend PRs must include screenshots showing the changed interface. Before/after comparisons are recommended, along with screenshots at the relevant interface languages and desktop/narrow widths. State what was actually verified and which cases remain unverified. Use the local demo for public examples and preserve the documented privacy boundary.

The visual scheme contract covers surface styling. Proposed copy, controls, or changes to element positions, dimensions, or behavior go through core product review. Explain the expected improvement to users and state up front that the proposal may be declined if it conflicts with the owner's product direction.

Optional modules that stay within their extension boundary will generally be accepted when they have no substantial problems, such as excessive code growth, evident quality issues or security concerns. Keep their implementation and review evidence together so reviewers can assess the contribution by its owning path.

## Work locally

Use Node.js 24+ and Git. Windows can use the included `runtime/node.exe` in place of `node`. Runtime code uses Node's built-in modules; no package installation is needed for the existing application.

```text
node scripts/test.mjs
node scripts/test.mjs --list
node scripts/test-frontend.mjs
node scripts/check-boundaries.mjs
node --test agents/cursor/tests/*.test.mjs
node --test features/<id>/tests/*.test.mjs
```

`npm test` is an equivalent shortcut for the complete project check when npm is installed. The bundled Windows Node can run `runtime/node.exe scripts/test.mjs` directly; npm is not required.

On Windows, both test entrypoints prefer the manifest-verified bundled Node for
the suite and its child processes. This avoids WindowsApps activation delays
consuming service/tray readiness budgets. A checkout without a bundled Node
keeps the invoking runtime; a present but invalid bundle fails verification.
Both entrypoints default to four concurrent test files to limit fixture I/O
contention; an explicit `--test-concurrency` option takes precedence.

The project test entrypoint discovers shared tests and tests inside Agent, processing backend, feature and visual scheme directories. Run focused checks directly, then run the full suite. The [extension guide](EXTENDING.md#verify-without-personal-data) maps checks to the boundaries they verify.

For agents on servers without a browser, use the [browser-free frontend framework](FRONTEND_TESTING.md). It runs real application interactions and language scenarios with deterministic fixtures; pixel rendering and operating-system behavior remain separate acceptance checks.

The boundary checker examines literal implementation references and descriptor imports. It is an ownership aid, not a security sandbox; calculated paths, business-name branches and enable-gate correctness still need review.

## Pull requests and CI

`main` is the development integration branch. `stable` advances only to a successfully verified release commit and is never developed independently. Version tags such as `v0.1.0` identify immutable commits; never move an existing release tag or rewrite shared history.

Start a feature or fix branch from the latest `main`. External contributors use a fork and open a pull request against `main`. Describe the concrete problem, scope, tests, remaining limits and, for interface changes, screenshots. Suggest the names and contribution scope of any participating Agents (or “None”); never disclose private conversations or credentials. The submitter remains responsible for reviewing and testing the change. Maintainers review product direction and correctness, require the applicable checks, Squash merge and delete the completed branch.

**PR checks** starts automatically when a PR is opened or updated. Basic checks cover the discovered tests, frontend contracts and module boundaries. Launcher, runtime, build, packaging or installation changes add checks for each affected platform. Normal PRs do not upload full installation packages. New commits cancel superseded PR runs. Fork code runs with read-only repository access, no personal credentials or paid model calls; a maintainer may have to approve an external contributor's workflow before GitHub executes it. Approval to run CI is separate from approval to merge.

Full platform builds are reserved for the maintainer-dispatched **Stable release** workflow. It verifies one fixed candidate commit, including the supported Windows/macOS native lifecycle, package smoke checks and Linux/WSL upload entrypoint. A previous successful run does not verify a later commit. Ordinary merges do not repeat the full release matrix.

Use only standard GitHub-hosted runners. While a repository is private, its account's included compute/storage allowance applies; maintainers must check the account's current usage and retain a zero paid budget. Public repositories' standard-runner compute is free; artifact/cache storage remains separately limited. Never enable a larger paid runner or raise a budget without explicit spending authorization. CI uses synthetic records, no personal diary/configuration and no real model calls.

## Stable releases

1. Finish local checks and rebuild any changed native launcher on its target operating system. The candidate's source, native files, official runtime archives and fingerprint manifests must agree. Commit changed generated release inputs before selecting the final candidate.
2. Select the exact candidate commit and a new version matching `package.json`. Dispatch **Stable release** (`stable-release.yml`) from `main` with `candidate` set to the full 40-character commit SHA and `version` set to the package version without the `v` prefix (for example `0.1.0`). Builds and tests use that commit even if development continues on `main`.
3. Require the complete supported-platform validation, clean package installation, readiness and bounded native exit checks to pass. Verify repository-provided files as well as the final package. A build/test failure does not advance `stable`.
4. Once verified release files are ready, publication creates the immutable version tag, publishes the matching packages/checksums/release notes, and creates or fast-forwards `stable` to the tested candidate. Never promote a different head merely because it is newer.
5. Publish the version, compatibility, known limitations and update instructions. Repair a bad release with a new fix or revert commit and a new version; never move an old tag or rewrite public history.

Release candidates' temporary Actions artifacts expire after seven days. The cleanup workflow removes only obsolete temporary artifacts and caches; preserve workflow records, Git source, release assets/tags and diary data. Keep total artifact/cache size within the account's actual allowance: short retention alone does not bound frequent large uploads. Download or publish approved packages before temporary artifacts expire. Formal installation packages belong in GitHub Releases, rather than short-lived Actions artifacts. Do not store personal state in either location.

For local packaging, choose a new output directory for each run:

```text
node scripts/test.mjs --test-concurrency=4
node scripts/package-desktop.mjs --platform win32 --arch x64 --output .local/distributions/local-win32-x64-YYYYMMDD-HHMMSS
node scripts/smoke-desktop-package.mjs --package .local/distributions/local-win32-x64-YYYYMMDD-HHMMSS
```

Replace the timestamp placeholder. On macOS, build on macOS with `--arch universal` before packaging and verify both Apple Silicon and Intel. See [the native build guide](MAC_RECORDS_V2_HANDOFF.md). Quit the exact installation before rebuilding its native files; existing verified repository binaries can be packaged without modifying a running installation.

Run from a development checkout. Runtime release candidates omit tests, test-only fixtures, non-runtime examples, and historical records; the local demo's frozen runtime seeds are included. Tests use isolated project-local installations and synthetic records; they do not authorize model calls, real-history imports, diary synchronization, or external publication.

Windows restart fixtures must include the bundled `runtime/node.exe`: a replacement starts without the consumed launch request and must not depend on the runner's PATH. Register cleanup before launching. If the worker/control channel fails, use the test-only `tests/helpers/windows-tray.mjs` fallback to verify each native lease against the isolated executable path and process start time, stop that owner, and wait for exit before removing installation files. A passed retry does not clean up an earlier failed run; never stop trays by executable name alone.

Keep temporary files, subprocess homes, caches, and private results inside the installation. Read original agent history without modifying it. Do not add personal diary content, credentials, or private runtime files to fixtures or screenshots. The reviewed `local-demo-v2` corpus has one explicit owner-authorized exception: selected development summaries of this project under its internal name AIdiary with privacy edits and an English translation. Its simulated activity profile was calibrated against anonymous aggregate statistics of published diaries under separate owner authorization. Neither exception authorizes importing further real history.

## Maintain the local demo

Run `node agent.mjs demo` to open the real application with frozen sample data; `--no-open` returns the local address. No personal setup, history access, model or Git operation is needed. See [docs/DEMO.md](DEMO.md) for provenance, session isolation, language selection and extension hooks.

Frontend, backend-interface and optional-feature changes must stay compatible with the demo. Reuse the normal API, validation, persistence and undo path. Browser components use the host's injected transport and storage; demo sessions reset on every page load and must not touch personal browser state. Keep feature seed data and lazy `demo.initialize` hooks in their owning modules. Update both language variants and the seed validators when a format changes; do not silently omit an unsupported browser feature.

Preserve varied project lifetimes, concurrency and activity patterns when maintaining the corpus. Check anonymous aggregate shape profiles, including sparse short sessions, separated bursts and long message-length tails; do not replace them with uniform daily counts or evenly spaced waves. Anchors and feature observations must agree on the same simulated messages. Keep private statistical analysis outside version control and never reread personal diaries at demo startup.

Verify independent tabs, refresh/reset, model/Git blocking, service coexistence and a clean installation without personal configuration, alongside relevant module tests. Check desktop and narrow layouts in both languages for UI changes. Recreate the README product screenshots from this dataset and update their provenance when necessary. Frozen demo data belongs only in the scripts repository and its runtime release candidates.

## Choose the right module

| Change | Location |
| --- | --- |
| Shared diary processing, publication, and synchronization | `core/` |
| Commands, setup, local service, and application assembly | `app/` |
| Timeline, navigation, and feature hosting in the browser | `web/` |
| An agent's collection, export, schema, wrapper, and tests | `agents/<id>/` |
| An executable model backend | `processing/backends/<id>/` |
| An optional feature's code, prompts, assets, schema, tests, documentation and history | `features/<id>/` |
| A visual scheme's styles, manifest, demo preview and supporting evidence | `visual-schemes/<id>/` |
| Small environment-independent helpers shared across layers | `shared/` |

Follow [EXTENDING.md](EXTENDING.md) for descriptor fields, capability owners, a minimal feature skeleton, Agent integration and validation. A genuine export can use the existing imported-record adapter until a native collector exists; accepting a source kind is not evidence of native collection. Model backends live separately in `processing/backends/<id>/`; locating an executable is not evidence of successful inference.

## Check and describe the change

- Preserve public root commands, wrapper arguments, skill discovery, source identities, and published data formats unless the task explicitly changes them.
- Verify realistic behavior at the boundary you changed: collection coverage, module discovery, HTTP/browser assets, publication, or the isolated runtime candidate. A test that only repeats the implementation is insufficient.
- For interface changes, check both desktop and narrow layouts and the relevant keyboard interactions. Separate browser evidence from HTTP/DOM checks.
- Update the module documentation and user instructions when behavior changes. Keep documentation primarily in English; the Chinese README should describe the same user paths.
- Review the changed path list: extension business changes, test fixtures, documentation and evidence should remain under their owner. Explain shared contract changes by the generic capability they add or preserve, with no framework/feature-specific branch. For core or frontend changes, include the user-experience rationale and frontend screenshots described above.
- Report what changed, the checks actually performed, and remaining limits. Historical acceptance in `docs/history/` does not establish acceptance of a new version.

The scripts and selected diary data checkout are independent repositories. New installations use `VibeDaysScripts` and `VibeDaysData`; existing `AIdiaryScripts` and `AIdiaryData` paths and repository identities stay unchanged. Commit only the authorized repository and files. A code change does not authorize changing diary data, pushing code, publishing a release, or running a model.

## Prepare a runtime candidate

The repository's Windows EXE and `runtime/node.exe` are versioned public files. Verify them with `node scripts/verify-repository-bundle.mjs`; the check also compares native source fingerprints using normalized text line endings, so clones and ZIP downloads behave consistently. The project test entrypoint verifies an enrolled prebuilt launcher instead of recompiling it. After changing Windows native sources or embedded icons, quit the identified application, run `node scripts/build-desktop.mjs`, and verify again; the build refreshes its native file/source manifest. Refresh the pinned official runtime with `node scripts/prepare-repository-runtime.mjs`. Never copy an existing private installation as a bundle. The macOS checkout includes a Universal AppKit launcher and both compressed official Node runtimes. Build with `node scripts/build-desktop.mjs --arch universal`; preserve the Windows entries when recording the Mac manifest. Verify each platform explicitly with `--platform win32` and `--platform darwin`.

```text
node scripts/release-prepare.mjs --output <new-project-local-empty-directory>
```

An optional `--public-url` sets the confirmed script target in candidate guides. Preparation checks the runtime and user-document closure and writes file hashes; it creates local review files only. Publication and changing repository visibility remain separate actions. An unknown URL stays an explicit placeholder.

By default only extensions declaring `distribution.defaultIncluded: true` are copied. Add `--features none` for a core-only candidate or `--features <id>,<id>` for an explicit selection, including a private extension only when intended. Feature prompts and public documentation remain in their owning directory. Tests, fixtures and feature `history/` are excluded. Generic guides and the skill must remain usable without any extension directory.

## Update a manifest-managed local installation

Use a trusted, locally reviewed candidate. First confirm that the target service belongs to this installation and is idle, then stop it before applying files. The updater does no network access and does not stop processes. Both paths must stay inside the diary workspace:

```text
node scripts/release-update.mjs --candidate <candidate-directory> --target <installed-scripts-directory> --check
node scripts/release-update.mjs --candidate <candidate-directory> --target <installed-scripts-directory> --apply
```

`--check` is the default and does not write. Both directories need `release-manifest.json`. The tool verifies every candidate hash and every previously managed installed file before writing. It stops on local modifications, missing managed files, links or a new managed filename colliding with an unmanaged file. Resolve a conflict explicitly; do not bypass it by inventing a manifest or deleting user work.

Apply updates or removes only the previous manifest's unmodified managed files, installs non-conflicting new files and replaces the manifest last. Unmanaged directories, private extensions and `.local` are preserved. Backups and the result record stay under the target's `.local/release-updates/`; a write failure triggers rollback. A legacy checkout without a release manifest is outside this helper's migration contract: obtain a separate clean manifest-managed installation and enroll it through the documented setup workflow. Restart the identified service and verify its health/version after a successful update.
