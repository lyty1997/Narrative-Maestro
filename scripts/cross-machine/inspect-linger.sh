#!/usr/bin/env bash
# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：只读复查 164 首次启用前的已知用户服务，不启用驻留，不替代本机核准。
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C SYSTEMD_COLORS=0 SYSTEMD_PAGER=cat
stop() { printf 'STOP 164 %s / keep linger unchanged\n' "$1" >&2; exit 1; }
trap 'stop inventory-unavailable' ERR
expect_output() {
  local reason=$1 expected=$2 result
  shift 2
  result=$("$@") || stop "$reason"
  [[ $result == "$expected" ]] || stop "$reason"
}
[[ $# == 0 && $EUID == 1000 ]] || stop scope
expect_output instance f08d2de2-0bfe-45ec-8f01-81e3c3a257f1 systemd-id128 machine-id --uuid
expect_output account lyty id -un
expect_output account 1000 id -u
[[ $HOME == /home/lyty ]] || stop account
expect_output writer 1001 id -u nm-lab-writer
expect_output writer nm-lab-writer id -Gn nm-lab-writer
writer=$(getent passwd nm-lab-writer) || stop login
[[ $writer != *$'\n'* && ${writer##*:} == /usr/sbin/nologin ]] || stop login
expect_output prior-state no loginctl show-user lyty -p Linger --value
for file in /run/user/1000/docker.sock "$HOME/nm348-lab/data-run.json"; do
  [[ -x ${file%/*} && ! -e $file && ! -L $file ]] || stop busy
done
u() { systemctl --user --no-pager --no-legend --plain "$@"; }
sockets=(dirmngr.socket gpg-agent-browser.socket gpg-agent-extra.socket gpg-agent-ssh.socket gpg-agent.socket keyboxd.socket pk-debconf-helper.socket)
timer=launchpadlib-cache-clean.timer
standard=("${sockets[@]}" "$timer" session-migration.service)
runtime=("${sockets[@]}" "$timer" dbus.service dbus.socket snapd.session-agent.socket)
startup=("${sockets[@]}" "$timer" dbus.socket snapd.session-agent.socket -.slice app.slice basic.target default.target paths.target sockets.target timers.target)
enabled=$(u list-unit-files --state=enabled,enabled-runtime,linked,linked-runtime |
  awk '$2 != "enabled" {exit 1} {print $1}' | sort) || stop enable-state
active=$(u list-units --state=active,activating,reloading,failed,deactivating --type=service,socket,timer,path |
  awk '$2 != "loaded" || $3 != "active" {exit 1} {print $1}' | sort) || stop active-state
tree=$(u list-dependencies --all default.target | awk 'NF {print $1}' | sort -u)
[[ $enabled == "$(printf '%s\n' "${standard[@]}" | sort)" ]] || stop changed-enable-list
[[ $active == "$(printf '%s\n' "${runtime[@]}" | sort)" ]] || stop changed-active-list
[[ $tree == "$(printf '%s\n' "${startup[@]}" | sort -u)" ]] || stop changed-default-target
# 同时核对套接字和定时器激活的服务，防止只检查已运行的服务。
services=()
for unit in "${sockets[@]}" "$timer" dbus.socket snapd.session-agent.socket; do
  case $unit in
    gpg-agent*.socket) service=gpg-agent.service ;;
    *) service=${unit%.*}.service ;;
  esac
  expect_output changed-activation "$service" u show -p Triggers --value "$unit"
  services+=("$service")
done
stale=0
for unit in "${runtime[@]}" "${services[@]}" session-migration.service default.target basic.target paths.target sockets.target timers.target; do
  details=$(u show --property=LoadState,FragmentPath,DropInPaths,NeedDaemonReload "$unit") || stop load-state
  grep -Fqx 'LoadState=loaded' <<<"$details" || stop load-state
  grep -Fqx "FragmentPath=/usr/lib/systemd/user/$unit" <<<"$details" || stop unit-origin
  grep -Fqx 'DropInPaths=' <<<"$details" || stop unit-override
  if grep -Fqx 'NeedDaemonReload=yes' <<<"$details"; then
    stale=1
  else
    grep -Fqx 'NeedDaemonReload=no' <<<"$details" || stop reload-state
  fi
done
empty_directory() {
  local part base=/ found
  local -a parts
  IFS=/ read -r -a parts <<<"${1#/}"
  for part in "${parts[@]}"; do
    [[ -d $base && -x $base && -r $base ]] || stop inaccessible
    base=${base%/}/$part
    [[ ! -L $base ]] || stop unit-link
    if [[ ! -e $base ]]; then return 0; fi
    [[ -d $base ]] || stop directory
  done
  [[ -x $base && -r $base ]] || stop inaccessible
  found=$(find "$base" -mindepth 1 ! -type d -print -quit) || stop inaccessible
  [[ -z $found ]] || stop custom-unit
}
for folder in "$HOME/.config/systemd/user" "$HOME/.config/systemd/user.control" "$HOME/.local/share/systemd/user" \
    /run/user/1000/systemd/user /run/user/1000/systemd/user.control /run/systemd/user \
    /usr/local/share/systemd/user /usr/local/lib/systemd/user; do
  empty_directory "$folder"
done
# Ubuntu 的 systemd 软件包将 XDG 入口链接到 /etc/systemd/user，只接受这一份已核实的系统目录。
expect_output xdg-origin /etc/systemd/user readlink -e /etc/xdg/systemd/user
expect_output owner $'0\n0' stat -c '%u' /etc/xdg/systemd/user /etc/systemd/user
installed=$(find /etc/systemd/user -mindepth 1 ! -type d -printf '%P %l\n' | sort)
expected=$(
  for unit in "${standard[@]}"; do
    case $unit in
      *.socket) target=sockets ;;
      *.timer) target=timers ;;
      *.service) target=graphical-session-pre ;;
    esac
    printf '%s.target.wants/%s /usr/lib/systemd/user/%s\n' "$target" "$unit" "$unit"
  done | sort
)
[[ $installed == "$expected" ]] || stop system-overrides
[[ $stale == 0 ]] || stop stale-definitions
expect_output changed no loginctl show-user lyty -p Linger --value
printf '164 baseline matches / enabled=%d active=%d / linger=no / local approval still required\n' "${#standard[@]}" "${#runtime[@]}"
