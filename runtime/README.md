# Bundled official Node.js 24.22.2

Windows x64 uses the unmodified `node.exe` and upstream `LICENSE` beside it.
macOS uses the unmodified official arm64 and x64 archives in `archives/`, with
separate upstream notices in `LICENSE-darwin-arm64` and `LICENSE-darwin-x64`.
Every version, official nodejs.org URL, archive hash, extracted binary hash and
license hash is recorded in `bundle-manifest.json` and pinned in source.

The Universal `VibeDays.app` selects its executing architecture, verifies the
archive, and extracts only Node and its license into installation-local
`.local/bundled-node/`. Extraction happens before the three-second version probe;
no online download, compilation or separately installed Node is needed. Cached
bytes are checked on every launch. Interrupted extraction cannot publish a
partial cache; corrupt files or symlink paths fail closed with Agent guidance.
Keep the entire checkout, including the App and this directory, together.

Maintainers run `node scripts/prepare-repository-runtime.mjs` to obtain official
inputs, and `node scripts/verify-repository-bundle.mjs --platform win32` or
`--platform darwin` to verify the reviewed files. Git and any chosen AI backend
still require normal setup and login. These runtimes contain no credentials or
personal data. macOS uses ad-hoc signing, not Developer ID notarization.
