# Changelog

## 0.1.1

- Group agents inside desktop and laptop screens in both README overview illustrations.
- Clarify that diary organization uses the user's own trusted AI subscription or API.
- Refresh the contributor links and align the macOS app's release version and build number.

This is a documentation and release-metadata update to 0.1.0. Diary formats, existing configuration and device identities are unchanged; the compatibility notes and known platform limitations below still apply.

## 0.1.0

Initial stable-release candidate. The corresponding GitHub Release records the exact verified commit, supported platform results, packages and SHA-256 checksums. This entry alone does not establish that a candidate has passed release validation.

- One private diary across supported Codex, Cursor, Claude Code and imported ChatGPT conversations, with model-free sanitized record upload and a separately configured central processor.
- Windows tray and macOS menu-bar applications; Linux/WSL upload-only entrypoint.
- Human-preserving editing, optional modules/visual schemes, isolated bilingual demo and contextual history export.
- Separate `main` development and verified `stable` release channels, automatic PR checks and maintainer-triggered complete release validation.

### Compatibility and known limits

- Requires Node.js 24+ and Git. Windows and macOS complete distributions include the pinned Node runtime inputs; Linux/WSL follows the local-tools runbook.
- User diary data remains private and independent of the software repository. Back up private configuration/data before an authorized upgrade. Existing installations retain their selected branch and device identity.
- macOS uses an ad-hoc integrity signature, without Developer ID signing or Apple notarization. CI execution does not prove internet-download Gatekeeper acceptance. Follow normal system approval; do not disable operating-system protection.
- Windows binaries are not Authenticode publisher-signed. Native CI verifies their behavior; it does not verify SmartScreen decisions for a fresh internet download.
- Linux/WSL uploads records only. Continuous upload is started by the user and does not provide reboot autostart.
- Live source/account coverage and model availability depend on the user's configuration. Synthetic CI does not verify a personal provider, account or diary.
- Companion artwork has separate terms; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Fixes use a new version and forward/revert commits. Existing version tags are immutable.
