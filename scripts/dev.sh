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
  local groups own foreground stat unused
  if [[ -r "/proc/$$/stat" ]] && IFS= read -r stat < "/proc/$$/stat"; then
    # 最后一个右括号之后依次为 state、ppid、pgrp、session、tty_nr、tpgid。
    read -r unused unused own unused unused foreground unused <<< "${stat##*) }"
  else
    groups="$(trap '' TSTP; exec ps -o pgid=,tpgid= -p "$$")" || return 1
    read -r own foreground <<< "$groups"
  fi
  [[ "$own" =~ ^[1-9][0-9]*$ && "$own" == "$foreground" ]]
}
wait_for_foreground() {
  # 对运行中的后台作业执行 fg 可以只改变终端归属，不发送信号。后台期间等 coproc 管道，
  # 定时检查前台组；外层退出关闭管道后改为等待控制器回收。
  local unused
  while [[ "$pause_requested" == false ]] && kill -0 "$manager_pid" 2>/dev/null; do
    if in_foreground; then return 0; fi
    IFS= read -r -t 0.1 unused <&6
    if (( $? == 1 )); then break; fi
  done
  return 1
}
run_foreground_job() {
  # 由这个子 shell 执行 fg。外层等收尾管道时仍可转发 pnpm 的定向信号。
  set -m
  node "$ROOT_DIR/scripts/dev-manager.mjs" --controller "$mode" "$$" "$PPID" "$launcher_parent" "$@" 5>&1 >&3 2>&7 3>&- 6<&- 7>&- &
  manager_pid=$!
  printf '%s\n' "$manager_pid"
  exec >&3 3>&- 7>&-
  # bg 后的运行中作业被 fg 时，Bash 不保证再发 SIGCONT。终端仍在外层组时由作业 shell 转发暂停。
  local pause_requested=false
  trap 'pause_requested=true; kill -TSTP "$manager_pid" 2>/dev/null || true' TSTP
  while true; do
    if wait_for_foreground; then
      fg %1
    else
      wait "$manager_pid"
    fi
    status=$?
    if [[ -z "$(jobs -s -p %1 2>/dev/null)" ]]; then
      # wait 可因转发 TSTP 先返回；等控制器确认子树已暂停或退出。
      kill -0 "$manager_pid" 2>/dev/null && continue
      exit "$status"
    fi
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
    pause_requested=false
    kill -USR2 "$manager_pid" 2>/dev/null || { wait "$manager_pid"; exit $?; }
  done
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
exec 3>&1
if in_foreground && { exec 4<>/dev/tty; }; then
  # Bash 用 stderr 定位作业控制终端。服务的 stderr 通过 fd 7 保留调用者的重定向。
  coproc DEV_JOB { exec bash "${BASH_SOURCE[0]}" --terminal-job "$launcher_parent" "$mode" "$@" 6<&0 <&4 7>&2 2>&4 4<&-; }
  wait_pid=$DEV_JOB_PID
  exec 5<&"${DEV_JOB[0]}" 3>&- 4<&-
  read_job_pipe manager_pid || exit 1
else
  coproc DEV_JOB { exec node "$ROOT_DIR/scripts/dev-manager.mjs" --controller "$mode" "$$" "$$" "$launcher_parent" "$@" 5>&1 >&3 3>&- </dev/null; }
  wait_pid=$DEV_JOB_PID
  manager_pid=$wait_pid
  exec 5<&"${DEV_JOB[0]}" 3>&-
fi
if [[ "$stop_requested" == true ]]; then forward_stop; fi
# 控制器和监督者各持写端。即使控制器先被强杀，也要等监督者回收服务后才取得 EOF。
while read_job_pipe line; do :; done
exec 5<&-
manager_pid=

# wait 可被 trap 中断；继续等待直到管理器实际收敛，不能把信号转发当作收尾完成。
while true; do
  wait "$wait_pid"
  status=$?
  if ! kill -0 "$wait_pid" 2>/dev/null; then
    exit "$status"
  fi
done
