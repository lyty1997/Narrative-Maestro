#!/usr/bin/env bash
# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：164 本机首次核准的驻留步骤，不代替管理服务核准，不启动 Docker 或设备登记。
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
stop() { printf 'STOP 164 %s / check loginctl show-user lyty -p Linger\n' "$1" >&2; exit 1; }
[[ $# == 0 && $EUID == 1000 && $HOME == /home/lyty && $(id -un) == lyty ]] || stop account
[[ $(systemd-id128 machine-id --uuid) == f08d2de2-0bfe-45ec-8f01-81e3c3a257f1 ]] || stop instance
[[ -t 0 && -t 1 && -t 2 && $(tty) =~ ^/dev/tty[1-9][0-9]*$ ]] || stop local-console-required
[[ -z ${SSH_CLIENT-}${SSH_TTY-}${SSH_CONNECTION-} ]] || stop local-console-required
[[ $(loginctl show-session self -p Remote --value) == no ]] || stop session
cd /home/lyty/nm348-lab
[[ $PWD == "$(pwd -P)" && ! -L linger-init && -d linger-init ]] || stop directory
cd linger-init
[[ ! -L inspect-linger.sh && -f inspect-linger.sh && ! -e before && ! -L before ]] || stop baseline
/usr/bin/bash ./inspect-linger.sh
printf '%s\n' '164 ONLY: lyty (1000) user manager at boot and after logout.' \
  'No Docker startup, no appliance enrollment or batch authorization.' \
  'Rollback after verified shutdown: sudo loginctl disable-linger lyty'
read -r -p 'Type LINGER to approve this step only: ' answer
[[ $answer == LINGER ]] || stop cancelled
/usr/bin/bash ./inspect-linger.sh >/dev/null
(set -o noclobber; printf '164 lyty 1000 Linger=no\n' > before) || stop record
/usr/bin/sudo /usr/bin/loginctl enable-linger lyty || stop change-unconfirmed
[[ $(loginctl show-user lyty -p Linger --value) == yes ]] || stop readback
printf '164 LINGER READY / lyty only / no batch started\n'
