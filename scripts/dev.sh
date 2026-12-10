#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：将开发命令接入可等待的进程管理，并隔离前台中断信号。

set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
launcher_parent=$PPID
terminal_job=false
if [[ "${1:-}" == --terminal-job ]]; then
  terminal_job=true
  launcher_parent=$2
  shift 2
fi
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
run_foreground_job() {
  # 只有这个子 shell 阻塞在 fg。外层在 wait 中接收 pnpm 转发的定向信号。
  set -m
  node "$ROOT_DIR/scripts/dev-manager.mjs" --controller "$mode" "$$" "$PPID" "$launcher_parent" "$@" 5>&1 >&3 3>&- &
  manager_pid=$!
  printf '%s\n' "$manager_pid"
  exec >&3 3>&-
  while in_foreground; do
    fg %1
    status=$?
    [[ -n "$(jobs -s -p %1 2>/dev/null)" ]] || exit "$status"
    # 让控制器继续监护暂停的作业，包括检测此时被杀死的外层 pnpm。
    kill -CONT "$manager_pid" || exit 1
    # fg 因暂停而返回。让外层 shell 看见整个 pnpm 作业暂停，保留管理器供 fg/bg 恢复。
    pgid="$(ps -o pgid= -p "$$")"
    pgid="${pgid//[[:space:]]/}"
    if [[ "$pgid" =~ ^[1-9][0-9]*$ ]] && (( pgid > 1 )) &&
       [[ "$pgid" == "$launcher_parent" || "$pgid" == "$PPID" || "$pgid" == "$$" ]]; then
      kill -STOP -- "-$pgid"
    else
      kill -STOP "$$"
    fi
    kill -USR2 "$manager_pid" 2>/dev/null || break
  done
  if [[ -n "$(jobs -s -p %1 2>/dev/null)" ]]; then bg %1; fi
  wait "$manager_pid"
}
if [[ "$terminal_job" == true ]]; then
  run_foreground_job "$@"
  exit $?
fi
manager_pid=
stop_requested=false
forward_stop() {
  stop_requested=true
  if [[ -n "$manager_pid" ]]; then kill -TERM "$manager_pid" 2>/dev/null || true; fi
}
trap forward_stop INT TERM HUP
read_job_pipe() {
  local status
  while true; do
    IFS= read -r "$1" <&5
    status=$?
    if (( status <= 128 )); then return "$status"; fi
  done
}
if [[ -t 0 && -t 1 ]] && in_foreground; then
  # 管道先交接本次控制器 PID。控制器和监督者各持写端，二者都退出后外层才能读到 EOF。
  exec 3>&1 4<&0
  coproc TERMINAL_JOB { exec bash "${BASH_SOURCE[0]}" --terminal-job "$launcher_parent" "$mode" "$@" <&4 4<&-; }
  wait_pid=$TERMINAL_JOB_PID
  exec 5<&"${TERMINAL_JOB[0]}" 3>&- 4<&-
  read_job_pipe manager_pid || exit 1
  if [[ "$stop_requested" == true ]]; then forward_stop; fi
  while read_job_pipe line; do :; done
  exec 5<&-
  manager_pid=
else
  node "$ROOT_DIR/scripts/dev-manager.mjs" --controller "$mode" "$$" "$$" "$launcher_parent" "$@" &
  manager_pid=$!
  wait_pid=$manager_pid
  if [[ "$stop_requested" == true ]]; then forward_stop; fi
fi

# wait 可被 trap 中断；继续等待直到管理器实际收敛，不能把信号转发当作收尾完成。
while true; do
  wait "$wait_pid"
  status=$?
  if ! kill -0 "$wait_pid" 2>/dev/null; then
    exit "$status"
  fi
done
