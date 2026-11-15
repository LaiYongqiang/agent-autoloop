#!/usr/bin/env bash
set -euo pipefail

# Boot a local agent-autoloop hub+worker and optionally workbench-v2 against a target OSS workspace.
# Secrets are kept in memory or 0600 files inside AGENT_AUTOLOOP_HOME and are never printed.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TEMPLATE_RULES="${SCRIPT_DIR}/rules.json"

usage() {
  cat <<'EOF'
Usage:
  WORKSPACE_DIR=/path/to/oss-repo [WORKBENCH_DIR=/path/to/workbench-v2] ./examples/workbench-oss-dev/start-local-loop.sh

Environment variables:
  WORKSPACE_DIR          Required. Absolute path to the target OSS repository.
  WORKBENCH_DIR          Optional. Path to workbench-v2; if set, starts workbench-v2 alongside the hub.
  WORKBENCH_CMD          Optional. Command to start workbench-v2 (default: "npm start").
  AGENT_AUTOLOOP_HOME    Optional. Hub state directory (defaults to a private temp directory).
  AGENT_AUTOLOOP_KEEP_HOME Optional. Set to "1" to keep a generated temp directory on exit.
  AGENT_AUTOLOOP_FORCE_RULES Optional. Set to "1" to explicitly replace an existing rules.json.
  AUTOLOOP_PORT          Optional. Hub listen port (default: 3350).
  WORKBENCH_AUTOLOOP_KEY Optional. Existing source key for "workbench"; generated if unset.
  GITHUB_WEBHOOK_SECRET  Optional. Written to secrets.env (0600) as AGENT_AUTOLOOP_SECRET_GITHUB.
EOF
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi

if [[ -z "${WORKSPACE_DIR:-}" ]]; then
  echo "Error: WORKSPACE_DIR is required." >&2
  usage >&2
  exit 1
fi

if [[ ! -d "${WORKSPACE_DIR}" ]]; then
  echo "Error: WORKSPACE_DIR does not exist: ${WORKSPACE_DIR}" >&2
  exit 1
fi

WORKSPACE_DIR="$(cd "${WORKSPACE_DIR}" && pwd)"
AUTOLOOP_PORT="${AUTOLOOP_PORT:-3350}"
WORKBENCH_CMD="${WORKBENCH_CMD:-npm start}"

if ! [[ "${AUTOLOOP_PORT}" =~ ^[0-9]+$ ]] || (( AUTOLOOP_PORT < 1 || AUTOLOOP_PORT > 65535 )); then
  echo "Error: AUTOLOOP_PORT must be an integer between 1 and 65535." >&2
  exit 1
fi

if command -v agent-autoloop >/dev/null 2>&1; then
  AUTOLOOP_CMD=(agent-autoloop)
else
  AUTOLOOP_CMD=(node --disable-warning=ExperimentalWarning "${REPO_ROOT}/bin/agent-autoloop.ts")
fi

CREATED_TEMP_HOME=0
if [[ -z "${AGENT_AUTOLOOP_HOME:-}" ]]; then
  AGENT_AUTOLOOP_HOME="$(mktemp -d "${TMPDIR:-/tmp}/agent-autoloop-oss.XXXXXX")"
  chmod 700 "${AGENT_AUTOLOOP_HOME}"
  CREATED_TEMP_HOME=1
else
  mkdir -p "${AGENT_AUTOLOOP_HOME}"
  chmod 700 "${AGENT_AUTOLOOP_HOME}"
  AGENT_AUTOLOOP_HOME="$(cd "${AGENT_AUTOLOOP_HOME}" && pwd)"
fi
export AGENT_AUTOLOOP_HOME

HUB_PID=""
WB_PID=""

cleanup() {
  local exit_code=$?
  for pid in "${WB_PID}" "${HUB_PID}"; do
    if [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null; then
      kill "${pid}" 2>/dev/null || true
      wait "${pid}" 2>/dev/null || true
    fi
  done
  if [[ "${CREATED_TEMP_HOME}" == "1" && "${AGENT_AUTOLOOP_KEEP_HOME:-0}" != "1" ]]; then
    rm -rf "${AGENT_AUTOLOOP_HOME}"
  fi
  exit "${exit_code}"
}
trap cleanup EXIT INT TERM

if [[ ! -f "${AGENT_AUTOLOOP_HOME}/config.json" ]]; then
  echo "Initializing agent-autoloop home on port ${AUTOLOOP_PORT}..."
  "${AUTOLOOP_CMD[@]}" init --agent codex --port "${AUTOLOOP_PORT}" --no-service >/dev/null
fi

# Bind the recipe's rules.json to the initialized worker name and target workspace.
RULES_FILE="${AGENT_AUTOLOOP_HOME}/rules.json"
if [[ -f "${RULES_FILE}" && "${AGENT_AUTOLOOP_FORCE_RULES:-0}" != "1" ]]; then
  echo "Error: refusing to overwrite existing rules: ${RULES_FILE}" >&2
  echo "Use a new dedicated AGENT_AUTOLOOP_HOME, or set AGENT_AUTOLOOP_FORCE_RULES=1 after backing it up." >&2
  exit 1
fi

node -e '
const fs = require("node:fs");
const [configPath, templatePath, outPath, workspaceDir] = process.argv.slice(1);
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
const rules = JSON.parse(fs.readFileSync(templatePath, "utf8"));
const workerName = config.worker?.name;
if (!workerName) throw new Error("Missing worker.name in config.json");
for (const agent of Object.values(rules.agents)) {
  agent.worker = workerName;
}
for (const rule of rules.rules) {
  rule.cwd = workspaceDir;
}
fs.writeFileSync(outPath, `${JSON.stringify(rules, null, 2)}\n`, { mode: 0o600 });
' "${AGENT_AUTOLOOP_HOME}/config.json" "${TEMPLATE_RULES}" "${RULES_FILE}" "${WORKSPACE_DIR}"

if [[ -n "${GITHUB_WEBHOOK_SECRET:-}" ]]; then
  umask 077
  printf 'AGENT_AUTOLOOP_SECRET_GITHUB=%s\n' "${GITHUB_WEBHOOK_SECRET}" > "${AGENT_AUTOLOOP_HOME}/secrets.env"
  chmod 600 "${AGENT_AUTOLOOP_HOME}/secrets.env"
fi

if [[ -z "${WORKBENCH_AUTOLOOP_KEY:-}" ]]; then
  WORKBENCH_AUTOLOOP_KEY="$("${AUTOLOOP_CMD[@]}" key new source workbench)"
fi

export WORKBENCH_AUTOLOOP_KEY
export WORKBENCH_AUTOLOOP_URL="http://127.0.0.1:${AUTOLOOP_PORT}"
export WORKBENCH_ATTENTION_MODE="active"

"${AUTOLOOP_CMD[@]}" check >/dev/null

echo "Starting agent-autoloop hub+worker at ${WORKBENCH_AUTOLOOP_URL} (workspace: ${WORKSPACE_DIR})..."
"${AUTOLOOP_CMD[@]}" up &
HUB_PID=$!

if [[ -n "${WORKBENCH_DIR:-}" ]]; then
  if [[ ! -d "${WORKBENCH_DIR}" ]]; then
    echo "Error: WORKBENCH_DIR does not exist: ${WORKBENCH_DIR}" >&2
    exit 1
  fi
  echo "Starting workbench-v2 (attention.mode=${WORKBENCH_ATTENTION_MODE}) from ${WORKBENCH_DIR}..."
  (
    cd "${WORKBENCH_DIR}"
    exec bash -lc "${WORKBENCH_CMD}"
  ) &
  WB_PID=$!
  wait "${HUB_PID}" "${WB_PID}"
else
  echo "workbench-v2 not started (set WORKBENCH_DIR to launch it together)."
  wait "${HUB_PID}"
fi
