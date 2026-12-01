# Verification evidence

Current development and release requirements are in [CONTRIBUTING.md](../CONTRIBUTING.md), [ARCHITECTURE.md](../ARCHITECTURE.md), and [DESKTOP.md](../DESKTOP.md). A release is verified by its fixed commit, CI results, package checksums, and release notes. Older checks do not establish acceptance of a later revision.

## Synthetic interface evidence

The following records use isolated fixtures or the frozen local demo. Screenshots document the interface at the recorded revision; they do not establish personal history collection, real model execution, or device acceptance.

- [Diary controls and language](2026-11-23-controls-language/README.md)
- [Expanded diary items](2026-11-23-diary-items/README.md)
- [Compact diary layout](2026-11-23-diary-density/README.md)
- [New diary editing](2026-11-25-new-diary/README.md)
- [Diary loading and error states](2026-11-26-diary-read-status/VERIFICATION.md)
- [Version warning](2026-11-26-script-version-warning/README.md)
- [Appearance controls](2026-11-27-appearance-controls/README.md)
- [Menus and dialogs](2026-11-27-menu-dialog-audit/README.md)
- [Todo evidence](../../features/todo/history/VERIFICATION.md)
- [Companion evidence](../../features/companion/history/VERIFICATION.md)
- [Canvas scheme evidence](../../visual-schemes/canvas/history/ACCEPTANCE_20261119.md)

Store new verification results with the owning module, state the tested revision and data scope, and distinguish automated, browser, native-platform, and external-service checks. Keep private logs, credentials, account-specific activity, and diary data outside version control.
