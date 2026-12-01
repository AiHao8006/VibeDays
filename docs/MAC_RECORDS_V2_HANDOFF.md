# Build and verify the macOS application

This guide describes the reproducible macOS build and acceptance path. The selected Release's exact commit and workflow results establish verification; historical claims or another platform's passing tests do not. Do not use an App whose source fingerprints are stale. The Darwin worker rejects it with `DESKTOP_NATIVE_BUILD_REQUIRED` before reading private configuration or starting services.

## Isolated build prerequisites

Use macOS 13.5+ with Xcode command-line tools, Git and Node.js 24+. A native build requires a usable Node runtime before opening a stale App. Keep the complete scripts checkout together in a writable directory. Do not copy an existing installation's `.local/`, private diary, credentials or device identity into a build checkout.

```sh
git status --short
git rev-parse HEAD
node --version
xcode-select -p
xcrun --find clang
```

Quit and verify the exact installation before replacing native files. Do not stop unrelated Node/Agent processes. If system tools are absent, use their normal installation/approval procedure; never disable Gatekeeper or change global quarantine policy.

## Build the Universal App

```sh
node scripts/build-desktop.mjs --arch universal
node scripts/verify-repository-bundle.mjs --platform darwin
lipo -archs VibeDays.app/Contents/MacOS/VibeDays
file VibeDays.app/Contents/MacOS/VibeDays
codesign --verify --deep --strict --verbose=2 VibeDays.app
git diff -- desktop/prebuilt-manifest.json
git ls-files -s VibeDays.app/Contents/MacOS/VibeDays
```

The architecture list must include `arm64` and `x86_64`. The build tool ad-hoc signs the App and records its source/file fingerprints. Preserve the Windows manifest entry. Never edit hashes by hand to bless a stale binary. Track `VibeDays.app/Contents/MacOS/VibeDays` as executable mode `100755`.

The official Node runtime archives and hashes are pinned in source. `node scripts/prepare-repository-runtime.mjs` can verify/prepare them; review every resulting diff and preserve their upstream licenses. The App extracts and validates the runtime for its own architecture under ignored `.local/bundled-node/`; no personal configuration belongs in the archive.

## Test native behavior and the final package

Run the discovered suite on both Apple Silicon and Intel, using synthetic fixtures and no personal model or diary. For a local build:

```sh
node --test tests/native-bundle-guard.test.mjs tests/desktop-native.test.mjs tests/desktop-controller.test.mjs tests/server-pause.test.mjs
node scripts/check-boundaries.mjs
node scripts/test.mjs --test-concurrency=4
node scripts/package-desktop.mjs --platform darwin --arch universal --output .local/distributions/mac-universal-YYYYMMDD-HHMMSS
node scripts/smoke-desktop-package.mjs --package .local/distributions/mac-universal-YYYYMMDD-HHMMSS
```

Replace the timestamp and use a new empty output directory. Validate ordinary checkout acquisition as well as the final archive. The smoke test installs only manifest-managed public files, uses synthetic state and checks readiness plus bounded native shutdown. Inspect launcher/source/runtime manifest changes, commit approved rebuilt inputs, and select the fixed release candidate only afterward. A later source change requires another verification. Follow [the release policy](CONTRIBUTING.md#stable-releases).

## Distribution limitations

Keep `VibeDays.app` beside its scripts/resources/runtime; it is not a standalone App to move by itself to `/Applications`. The ad-hoc signature provides integrity and Apple Silicon execution but is not Developer ID signing or Apple notarization. A CI launch does not establish Gatekeeper acceptance of an internet download. Use the normal macOS approval path and report actual blocking evidence; never bypass system security or invent a signing identity. See [DESKTOP.md](DESKTOP.md#download-ready-macos-checkout-135).
