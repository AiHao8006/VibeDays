#!/usr/bin/env bash
set -euo pipefail
scripts_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
command_name="${1:-status}"
if [[ $# -gt 0 ]]; then shift; fi
case "$command_name" in
  status|once|configure|watch|import-history) collector_args=("$command_name" "$@") ;;
  start) collector_args=(watch "$@") ;;
  collector) collector_args=("$@") ;;
  help|--help|-h)
    printf '%s\n' 'Linux/WSL upload-only launcher: status (default), configure, once, import-history, watch (or start), collector <command>.'
    exit 0 ;;
  *)
    printf '%s\n' 'Linux/WSL uses upload-only collector commands: status, configure, once, import-history, watch. Main setup/integration runs on Windows/macOS.' >&2
    exit 2 ;;
esac
# Prefer an explicit runtime, then the ordinary-user installation-local tool.
# Keep the older project-local runtime location usable without copying it.
if [[ -n "${AIDIARY_NODE:-}" ]]; then
  node_bin="$AIDIARY_NODE"
elif [[ -x "$scripts_dir/.local/tools/node/bin/node" ]]; then
  node_bin="$scripts_dir/.local/tools/node/bin/node"
elif [[ -x "$(dirname -- "$scripts_dir")/.runtime/tools/node/node" ]]; then
  node_bin="$(dirname -- "$scripts_dir")/.runtime/tools/node/node"
else
  node_bin="$(command -v node || true)"
fi
if [[ -z "$node_bin" ]] || ! "$node_bin" -e 'if(Number(process.versions.node.split(".")[0])<24)process.exit(1)' >/dev/null 2>&1; then
  printf '%s\n' 'Node.js 24+ is required. Set AIDIARY_NODE to a verified executable, or install it at VibeDaysScripts/.local/tools/node/bin/node. See docs/LINUX_UPLOADER.md.' >&2
  exit 1
fi
export PATH="$(dirname -- "$node_bin"):$PATH"
cd -- "$scripts_dir"
# Inspection remains read-only; runtime writes stay in this installation.
if [[ "${collector_args[0]:-status}" != status ]]; then
  runtime_dir="$scripts_dir/.local/linux-runtime"
  umask 077
  mkdir -p "$runtime_dir/tmp" "$runtime_dir/cache"
  export TMPDIR="$runtime_dir/tmp" TMP="$runtime_dir/tmp" TEMP="$runtime_dir/tmp"
  export XDG_CACHE_HOME="$runtime_dir/cache"
fi
exec "$node_bin" "$scripts_dir/agent.mjs" collector "${collector_args[@]}"
