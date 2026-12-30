#!/usr/bin/env bash
set -euo pipefail

# Self-bootstrap script for swarm-it (invocable by dsh, codex, anti/agy, or humans).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

find_repo_root() {
  if [[ -n "${SWARM_IT_REPO:-}" && -f "${SWARM_IT_REPO}/pnpm-workspace.yaml" ]]; then
    (cd "${SWARM_IT_REPO}" && pwd)
    return 0
  fi
  if [[ -f "${SKILL_DIR}/.repo-root" ]]; then
    local recorded
    recorded="$(cat "${SKILL_DIR}/.repo-root" | tr -d '\r\n')"
    if [[ -n "${recorded}" && -f "${recorded}/pnpm-workspace.yaml" ]]; then
      (cd "${recorded}" && pwd)
      return 0
    fi
  fi
  local candidate
  candidate="$(cd "${SKILL_DIR}/../.." 2>/dev/null && pwd || true)"
  if [[ -n "${candidate}" && -f "${candidate}/pnpm-workspace.yaml" ]]; then
    echo "${candidate}"
    return 0
  fi
  return 1
}

if command -v swarm-it >/dev/null 2>&1; then
  exec swarm-it setup "$@"
fi

REPO_ROOT="$(find_repo_root || true)"
if [[ -z "${REPO_ROOT}" ]]; then
  echo "swarm-it bootstrap: could not locate swarm-it repository. Set SWARM_IT_REPO=/path/to/swarm-it." >&2
  exit 1
fi

cd "${REPO_ROOT}"
if [[ ! -d node_modules ]]; then
  pnpm install
fi

if [[ ! -f packages/shim/dist/cli.js || ! -f packages/daemon/dist/cli.js || ! -f apps/web/dist/index.html ]]; then
  pnpm --filter @swarm-it/protocol build
  pnpm --filter @swarm-it/shim build
  pnpm --filter @swarm-it/web build
  pnpm --filter @swarm-it/daemon build
fi

exec node "${REPO_ROOT}/packages/shim/dist/cli.js" setup "$@"
