#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  cat <<'HELP'
Usage:
  WORKSPACE_DIR=/path/to/oss-repo [WORKBENCH_DIR=/path/to/workbench-v2] ./examples/workbench-oss-dev/start-local-loop.sh

AGENT_AUTOLOOP_HOME: dedicated state directory; defaults to a private temporary directory.
AGENT_AUTOLOOP_KEEP_HOME=1: retain a generated temporary directory on exit.
AUTOLOOP_PORT: local hub port (default 3350 on first run; existing recipe port on restart).
WORKBENCH_CMD: Workbench command (default npm start).
PERSONAL_WORKBENCH_CONFIG: optional original config; read only to create a private copy.
WORKBENCH_AUTOLOOP_KEY: leave unset on first run; on restart, optionally verify the saved source key.
GITHUB_WEBHOOK_SECRET: optional first-run webhook secret; existing secrets are never overwritten.
Existing installations are refused. Only verified files created by this recipe can be reused.
HELP
  exit 0
fi
exec node "${SCRIPT_DIR}/local-loop.mjs"
