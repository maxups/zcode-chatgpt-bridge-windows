#!/bin/zsh
set -e
cd "${0:A:h}"
task_node=""
for candidate in "$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
  if [[ -x "$candidate" ]]; then task_node="$candidate"; break; fi
done
if [[ -z "$task_node" ]]; then task_node="$(command -v node || true)"; fi
if [[ -z "$task_node" ]]; then print '请先安装 Node.js 22 或更新版本。'; exit 1; fi
"$task_node" bin/bridge.mjs open
