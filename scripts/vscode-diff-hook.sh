#!/bin/sh
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

if [ -n "$AGY_VSCODE_DIFF_NODE_BIN" ] && [ -x "$AGY_VSCODE_DIFF_NODE_BIN" ]; then
  NODE="$AGY_VSCODE_DIFF_NODE_BIN"
elif command -v node >/dev/null 2>&1; then
  NODE=$(command -v node)
else
  for cand in /usr/bin/node /usr/local/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do
    if [ -x "$cand" ]; then
      NODE="$cand"
    fi
  done
fi

if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  printf '{"decision":"allow"}\n'
  exit 0
fi

exec "$NODE" "$SCRIPT_DIR/vscode-diff-hook.js"
