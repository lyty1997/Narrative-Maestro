#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：托管 CI 为临时密钥环及回环 TLS 准备依赖。本地只核对命令和绑定，不启动服务。
set -euo pipefail

packages=(python3-cryptography openssl)
case "${1:-}" in
  tls) ;;
  vault) packages+=(dbus gnome-keyring libglib2.0-bin python3-gi gir1.2-secret-1) ;;
  *) exit 2 ;;
esac
if [[ $# == 2 && $2 == --install ]]; then
  [[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "${RUNNER_OS:-}" == Linux ]]
  sudo apt-get update
  sudo apt-get install --no-install-recommends -y "${packages[@]}"
else
  [[ $# == 1 ]]
fi

/usr/bin/openssl version
/usr/bin/python3 -I -c 'from cryptography import x509'
if [[ "$1" == vault ]]; then
  for command in dbus-daemon gnome-keyring-daemon gdbus; do
    test -x "/usr/bin/$command" || { echo "缺少 $command" >&2; exit 1; }
  done
  /usr/bin/python3 -I - <<'PY'
import gi
gi.require_version("Secret", "1")
from gi.repository import Secret
PY
fi
