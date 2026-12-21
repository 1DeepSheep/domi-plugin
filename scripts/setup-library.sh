#!/bin/sh
# Run after plugin installation, including Macs with only Codex's Node runtime.
set -eu
root=$(CDPATH='' cd "$(dirname "$0")" && pwd)
for runtime in node "$HOME/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node"; do
  if "$runtime" --no-warnings -e '
    const [major, minor] = process.versions.node.split(".").map(Number);
    if (major < 22 || (major === 22 && minor < 15) || !require("node:sqlite").DatabaseSync) process.exit(1);
  ' >/dev/null 2>&1; then
    exec "$runtime" --no-warnings "$root/domi-repo.cjs" setup "$@"
  fi
done
echo '未找到支持 SQLite 的 Node.js。请在 Codex 中安装或选择 Node.js 22.15 及以上版本后重试。' >&2
exit 1
