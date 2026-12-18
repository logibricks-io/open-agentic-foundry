#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"

MODE="install"
RENDER_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --render-only)
      MODE="render-only"
      RENDER_DIR="${2:-}"
      if [[ -z "${RENDER_DIR}" ]]; then
        echo "[HALT] --render-only requires an output directory argument" >&2
        exit 1
      fi
      shift 2
      ;;
    --uninstall)
      MODE="uninstall"
      shift
      ;;
    --install)
      MODE="install"
      shift
      ;;
    *)
      echo "[HALT] Unknown flag: $1 (expected --install | --render-only <dir> | --uninstall)" >&2
      exit 1
      ;;
  esac
done

LAUNCH_AGENTS_DIR="${FOUNDRY_LAUNCHD_DIR:-${HOME}/Library/LaunchAgents}"
DAEMON_LABEL="io.logibricks.foundry.daemon"
RETRO_LABEL="io.logibricks.foundry.retro"

if [[ "${MODE}" == "uninstall" ]]; then
  for label in "${DAEMON_LABEL}" "${RETRO_LABEL}"; do
    plist="${LAUNCH_AGENTS_DIR}/${label}.plist"
    if [[ -f "${plist}" ]]; then
      launchctl bootout "gui/$(id -u)" "${plist}" 2>/dev/null || true
      rm -f "${plist}"
      echo "[OK] Removed ${plist}"
    fi
  done
  exit 0
fi

NODE_BIN="${FOUNDRY_NODE_BIN:-$(command -v node)}"
FOUNDRY_HOST="${FOUNDRY_HOST:-127.0.0.1}"
FOUNDRY_PORT="${FOUNDRY_PORT:-4310}"
FOUNDRY_DATA_DIR="${FOUNDRY_DATA_DIR:-${HOME}/.foundry-control-plane}"
FOUNDRY_LOG_DIR="${FOUNDRY_LOG_DIR:-${FOUNDRY_DATA_DIR}/logs}"
FOUNDRY_WORKTREE_ROOT="${FOUNDRY_WORKTREE_ROOT:-${HOME}/Documents/GitHub/worktrees.repo}"
FOUNDRY_LIGHT_SLOTS="${FOUNDRY_LIGHT_SLOTS:-4}"
FOUNDRY_HEAVY_VERIFY_SLOTS="${FOUNDRY_HEAVY_VERIFY_SLOTS:-1}"
FOUNDRY_DECISION_HMAC_SECRET="${FOUNDRY_DECISION_HMAC_SECRET:-}"

# Fail-closed security & worktree directory validations before generating launchd units:
if [[ -z "${FOUNDRY_DECISION_HMAC_SECRET}" || "${FOUNDRY_DECISION_HMAC_SECRET}" == "replace-with-32-byte-random-hex" || ${#FOUNDRY_DECISION_HMAC_SECRET} -lt 16 ]]; then
  echo "[HALT] FOUNDRY_DECISION_HMAC_SECRET must be set to at least 16 non-placeholder bytes" >&2
  exit 1
fi

case "${FOUNDRY_WORKTREE_ROOT}" in
  /tmp|/tmp/*|/private/tmp|/private/tmp/*|*/.codex/worktrees*)
    echo "[HALT] Forbidden FOUNDRY_WORKTREE_ROOT: ${FOUNDRY_WORKTREE_ROOT}" >&2
    exit 1
    ;;
esac

OUT_DIR="${LAUNCH_AGENTS_DIR}"
if [[ "${MODE}" == "render-only" ]]; then
  OUT_DIR="${RENDER_DIR}"
  mkdir -p "${OUT_DIR}"
else
  mkdir -p "${OUT_DIR}" "${FOUNDRY_DATA_DIR}" "${FOUNDRY_LOG_DIR}" "${FOUNDRY_WORKTREE_ROOT}"
fi

render_template() {
  local src="$1"
  local dst="$2"
  sed \
    -e "s|{{NODE_BIN}}|${NODE_BIN}|g" \
    -e "s|{{FOUNDRY_REPO_DIR}}|${REPO_DIR}|g" \
    -e "s|{{FOUNDRY_HOST}}|${FOUNDRY_HOST}|g" \
    -e "s|{{FOUNDRY_PORT}}|${FOUNDRY_PORT}|g" \
    -e "s|{{FOUNDRY_DATA_DIR}}|${FOUNDRY_DATA_DIR}|g" \
    -e "s|{{FOUNDRY_LOG_DIR}}|${FOUNDRY_LOG_DIR}|g" \
    -e "s|{{FOUNDRY_WORKTREE_ROOT}}|${FOUNDRY_WORKTREE_ROOT}|g" \
    -e "s|{{FOUNDRY_LIGHT_SLOTS}}|${FOUNDRY_LIGHT_SLOTS}|g" \
    -e "s|{{FOUNDRY_HEAVY_VERIFY_SLOTS}}|${FOUNDRY_HEAVY_VERIFY_SLOTS}|g" \
    -e "s|{{FOUNDRY_DECISION_HMAC_SECRET}}|${FOUNDRY_DECISION_HMAC_SECRET}|g" \
    "${src}" > "${dst}"

  chmod 600 "${dst}"

  if command -v plutil >/dev/null 2>&1; then
    plutil -lint "${dst}" >/dev/null
  fi
}

render_template "${SCRIPT_DIR}/${DAEMON_LABEL}.plist.template" "${OUT_DIR}/${DAEMON_LABEL}.plist"
render_template "${SCRIPT_DIR}/${RETRO_LABEL}.plist.template" "${OUT_DIR}/${RETRO_LABEL}.plist"

if [[ "${MODE}" == "render-only" ]]; then
  echo "[OK] Rendered and linted launchd plists in ${OUT_DIR}"
  exit 0
fi

for label in "${DAEMON_LABEL}" "${RETRO_LABEL}"; do
  plist="${OUT_DIR}/${label}.plist"
  launchctl bootout "gui/$(id -u)" "${plist}" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "${plist}"
done

echo "[OK] Installed and bootstrapped ${DAEMON_LABEL} and ${RETRO_LABEL}"
