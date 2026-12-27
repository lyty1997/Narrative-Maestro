#!/usr/bin/env bash
# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：使用预装离线包，串行启动、验证和关闭专用的用户态测试引擎。
set -euo pipefail
umask 077
[[ $# == 4 || ( $# == 5 && $5 =~ ^(fixtures|origin|pairing|e03)$ ) || ( $# == 6 && $5 == recover && $6 =~ ^[0-9a-f]{24}$ ) ]]
[[ $UID != 0 && $XDG_RUNTIME_DIR == "/run/user/$UID" ]]
[[ $(systemd-id128 machine-id --uuid) == "$1" ]]
ip -4 -o address show | awk '{print $4}' | cut -d/ -f1 | grep -Fx -- "$2" >/dev/null
key=$(awk 'NR==1 {printf "%s %s",$1,$2}' /etc/ssh/ssh_host_ed25519_key.pub | sha256sum)
[[ ${key%% *} == "$3" && $4 =~ ^[0-9a-f]{64}$ ]]
cd "$HOME/nm348-lab"
[[ $(pwd -P) == "$HOME/nm348-lab" && $(stat -c '%u:%a' .) == "$UID:700" ]]
printf '%s  data-check.mjs\n' "$4" | sha256sum -c -
exec 9>check.lock
flock -n 9
if [[ $# != 6 && -e data-run.json ]]; then
  echo '上轮未回收，请核实运行号后执行 recover。' >&2
  exit 1
fi

base=$PWD
export PATH="$base/docker-tools/bin:/usr/bin:/usr/sbin:/bin:/sbin"
export DOCKER_CONFIG="$base/docker-tools"
d="$XDG_RUNTIME_DIR/nm348-engine"
socket="$d/engine.sock"
unit=nm348-engine.service
[[ ! -e $socket && ! -L $socket ]]
mkdir -p "$base/engine/home" "$base/engine/store" "$d"
systemd-run --user --collect --unit="$unit" --property=Delegate=yes --property=UMask=0077 \
  --setenv="PATH=$PATH" --setenv="HOME=$base/engine/home" --setenv="XDG_RUNTIME_DIR=$d" \
  --setenv="XDG_CONFIG_HOME=$base/engine/home/.config" --setenv="DOCKERD_ROOTLESS_ROOTLESSKIT_STATE_DIR=$d/kit" \
  --setenv=DOCKERD_ROOTLESS_ROOTLESSKIT_NET=slirp4netns \
  "$base/docker-tools/bin/dockerd-rootless.sh" --host "unix://$socket" \
  --exec-root "$d/exec" --pidfile "$d/engine.pid" --data-root "$base/engine/store"

# 仅关闭本次创建的临时用户单元。中断后保留清单和卷供核验，禁止全局 prune。
shutdown_engine() {
  local result=$?
  systemctl --user stop "$unit" || result=1
  [[ ! -e $socket ]] || result=1
  exit "$result"
}
trap shutdown_engine EXIT
for i in {1..30}; do
  if docker --host "unix://$socket" info --format '{{.ServerVersion}}' 2>/dev/null; then
    ./node-v26.15.1-linux-x64/bin/node data-check.mjs "$1" "$2" "$3" "${@:5}"
    exit 0
  fi
  systemctl --user is-active --quiet "$unit"
  sleep 1
done
echo '专用用户引擎启动超时。' >&2
exit 1
