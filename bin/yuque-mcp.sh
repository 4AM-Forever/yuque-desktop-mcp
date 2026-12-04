#!/bin/sh
# Portable launcher: works from any directory and does not depend on the
# Node.js version installed on PATH (as long as it is >= 22.5).
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(dirname "$SCRIPT_DIR")

NODE_BIN="${YUQUE_NODE:-}"

if [ -z "$NODE_BIN" ]; then
  for candidate in \
    "$ROOT/runtime/node/node" \
    "$ROOT/runtime/node/bin/node" \
    "$ROOT/runtime/node.exe"
  do
    if [ -x "$candidate" ]; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi

if [ -z "$NODE_BIN" ] && command -v node >/dev/null 2>&1; then
  NODE_BIN=$(command -v node)
fi

if [ -z "$NODE_BIN" ]; then
  echo "[yuque-mcp] No Node.js runtime found." >&2
  echo "[yuque-mcp] Run setup.ps1 (Windows) to provision runtime/node, or set YUQUE_NODE." >&2
  exit 1
fi

"$NODE_BIN" -e "const v=process.versions.node.split('.');process.exit((+v[0]>22||(+v[0]===22&&+v[1]>=5))?0:1)" 2>/dev/null || {
  echo "[yuque-mcp] Node.js at $NODE_BIN is too old; need >= 22.5." >&2
  echo "[yuque-mcp] Set YUQUE_NODE or provision runtime/node." >&2
  exit 1
}

exec "$NODE_BIN" "$ROOT/src/index.js" "$@"
