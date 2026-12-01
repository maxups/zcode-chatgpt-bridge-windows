#!/bin/zsh
set -e
cd "${0:A:h}"
task_node=""
for candidate in "$HOME/.local/bin/node" /opt/homebrew/bin/node /usr/local/bin/node; do
  if [[ -x "$candidate" ]]; then task_node="$candidate"; break; fi
done
if [[ -z "$task_node" ]]; then task_node="$(command -v node || true)"; fi
if [[ -z "$task_node" ]]; then print '需要 Node.js 才能运行卸载器。'; exit 1; fi
"$task_node" scripts/uninstall.mjs
