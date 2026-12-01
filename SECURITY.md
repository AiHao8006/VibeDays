# Security policy

## Supported versions

Security fixes target the latest stable release and the current `main` development branch. Older releases may need an update to receive a fix. Report the exact version/commit, operating system and affected component.

## Report a vulnerability

Use GitHub's **Security → Report a vulnerability** for this repository when that private reporting option is available. If it is unavailable, contact [the maintainer](https://github.com/AiHao8006) through an available private contact method before disclosing exploit details. Do not put credentials, raw conversations, personal diary data or working exploit details in a public issue. A public issue may ask for a private reporting channel without sensitive details.

Provide a minimal synthetic reproduction, expected/actual behavior and impact. Use fictional accounts and records. Never send a live API token or an exported personal diary. Rotate any credential already exposed through its owning service.

## Scope

VibeDays stores private configuration and processing state under ignored installation directories. Agent histories are read-only sources. The user's private diary repository is independent from this scripts repository. Report violations of these boundaries, unsafe update paths, unintended model/network work or unauthorized data disclosure.

See [PRIVACY.md](PRIVACY.md) for acquisition and data handling. Automated tests use synthetic data; a test pass is not evidence that a real source/account or model has been exercised.
