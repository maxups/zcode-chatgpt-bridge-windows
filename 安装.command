#!/bin/zsh
set -e
cd "${0:A:h}"
task_node=""
for candidate in "$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
  if [[ -x "$candidate" ]]; then task_node="$candidate"; break; fi
done
if [[ -z "$task_node" ]]; then task_node="$(command -v node || true)"; fi
if [[ -z "$task_node" ]]; then print '需要 Node.js 22 或更新版本，请先安装 Node.js，再重新打开本文件。'; read -k 1; exit 1; fi
"$task_node" -e 'if(Number(process.versions.node.split(".")[0])<22)process.exit(1)' || { print '需要 Node.js 22 或更新版本。'; read -k 1; exit 1; }
if [[ ! -d node_modules/undici ]]; then
  task_npm="${task_node:h}/npm"
  if [[ ! -f "$task_npm" ]]; then task_npm="$(command -v npm || true)"; fi
  PATH="${task_node:h}:$PATH" "$task_node" "$task_npm" ci --ignore-scripts --omit=dev --no-fund
fi
"$task_node" scripts/install.mjs
