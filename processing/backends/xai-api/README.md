# xai-api

xAI credentials, bounded Responses API execution and API receipt evidence. In storage v2 this diary processor belongs to the central integrator; raw endpoints require no model or xAI credentials. Legacy profiles and fixtures retain their original backend identities. The supported processor is `grok-4.7 / low`; selecting it does not verify authentication or a successful model result.

## Credentials and local runtime

The backend first reads `XAI_API_KEY` from the executing process's environment. If that value is absent, it reads the selected processing runtime's private `xaiApiKeyFile`, defaulting to `<runtimeRoot>/xai-key.txt`. The file contains only the key as plain text; surrounding whitespace is trimmed. Keep it under this scripts installation's ignored `.local/`, with access limited to the local user. Do not put the key in `desktop-settings.json`, shared preferences, the data repository, commands copied into chat or diagnostic output.

For the root runtime the default is `.local/xai-key.txt`; an existing profile runtime normally uses `.local/profiles/<source-id>/xai-key.txt`. Determine the central processor or legacy profile's runtime from its actual saved binding; do not provision a separate model key for each raw upload endpoint. See [private configuration](../../../docs/PRIVATE_CONFIGURATION.md) for locations and authority. An existing `xaiApiKeyFile` override remains supported but must resolve inside `.local/` without directory links; ordinary `processing` settings do not expose a credential-path editor.

A temporary environment variable in one shell is available only to processes inheriting that environment. It does not configure an already-running tray owner or a later independent Finder/Explorer launch. For a persistent native-app installation, provision the correct private file through a local editor or another approved secret-entry method; never ask the user to paste the key into the conversation. If credentials were changed in the launch environment, quit the identified app and reopen from the intended environment before checking the actual requested operation.

`XAI_API_KEY_REQUIRED` means neither supported credential input supplied a usable key; `XAI_API_KEY_INVALID` and `XAI_KEY_FILE_INVALID` identify rejected input. Check only presence, location and file validity without displaying key bytes. Preserve checkpoints on failure and resume the original setup/operation after the user resolves the specific account/key requirement. A key file or successful configuration read is not API authentication evidence. Never silently switch the backend or model to recover. Keys, private requests, results and receipts stay project-local.

See [processing](../../README.md) for the shared interface and validation commands.
