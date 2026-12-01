#!/usr/bin/env bash
set -euo pipefail

# No installation or credentials are needed. Execute only the pinned official
# scanner after verifying its complete archive against the reviewed SHA-256.
task_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd -- "$task_root"
task_scanner_dir="$task_root/.local/security"
mkdir -p -- "$task_scanner_dir"
task_scanner_archive="$task_scanner_dir/gitleaks_8.30.1_linux_x64.tar.gz"
curl --fail --location --silent --show-error --retry 3 \
  'https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz' \
  --output "$task_scanner_archive"
printf '%s  %s\n' '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb' "$task_scanner_archive" | sha256sum --check --status
tar -xzf "$task_scanner_archive" -C "$task_scanner_dir" gitleaks
"$task_scanner_dir/gitleaks" git . --log-opts='--all' --redact --no-banner
