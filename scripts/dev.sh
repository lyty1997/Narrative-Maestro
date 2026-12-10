#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：将开发命令接入可等待的进程管理，并隔离前台中断信号。

set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mode="${1:-both}"
case "$mode" in
  both|api|web) ;;
  *) echo "不支持的开发模式：$mode" >&2; exit 2 ;;
esac

if (( $# )); then shift; fi
if [[ "$mode" != web && $# -gt 0 ]]; then
  echo "附加 Next 参数仅适用于独立 Web 入口。" >&2
  exit 2
fi
in_foreground() {
  local groups own foreground
  groups="$(ps -o pgid=,tpgid= -p "$$")" || return 1
  read -r own foreground <<< "$groups"
  [[ "$own" =~ ^[1-9][0-9]*$ && "$own" == "$foreground" ]]
}
if [[ -t 0 && -t 1 ]] && in_foreground; then
  # 使 Ctrl+C 只到管理器，而不让外层 pnpm 提前把一次正常停止当作失败。
  set -m
  node "$ROOT_DIR/scripts/dev-manager.mjs" --controller "$mode" "$$" "$PPID" "$@" &
  manager_pid=$!
  fg %1
  exit "$?"
fi

node "$ROOT_DIR/scripts/dev-manager.mjs" --controller "$mode" "$$" "$PPID" "$@" &
manager_pid=$!
forward_stop() {
  kill -TERM "$manager_pid" 2>/dev/null || true
}
trap forward_stop INT TERM HUP

# wait 可被 trap 中断；继续等待直到管理器实际收敛，不能把信号转发当作收尾完成。
while true; do
  wait "$manager_pid"
  status=$?
  if ! kill -0 "$manager_pid" 2>/dev/null; then
    exit "$status"
  fi
done
