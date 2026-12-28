#!/usr/bin/env bash
# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：部署者仅在写作机本机签发限定用途的原站邀请或激活码。
set +x
set -euo pipefail
umask 077
if [[ "$(uname -s)" != Linux || ! -t 0 || ! -t 1 || -n "${SSH_CLIENT:-}${SSH_CONNECTION:-}${SSH_TTY:-}" ]]; then
  echo '请在 Linux 写作机本机管理员终端运行。' >&2
  exit 1
fi
cd "$(dirname "${BASH_SOURCE[0]}")/.."
source scripts/lib/env-file.sh
source_private_env_file ./.env
source scripts/lib/migration-psql.sh

read -r -p '新户邀请输入 NEW，已有管理员激活输入 ACTIVATE：' purpose
read -r -p '本人邮箱：' email
[[ "$email" =~ ^[a-zA-Z0-9._+%-]+@[a-zA-Z0-9.-]+$ && ${#email} -le 254 ]] || exit 1
case "$purpose" in
  NEW) ids='NULL,NULL'; label='新户邀请码' ;;
  ACTIVATE)
    uuid='[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}'
    [[ "${AUTHOR_SETUP_ADMIN:-}" =~ ^($uuid):($uuid)$ ]] || { echo '请先指定原站管理员和工作空间。' >&2; exit 1; }
    ids="'${BASH_REMATCH[1]}'::uuid,'${BASH_REMATCH[2]}'::uuid"
    printf '核对已指定的账号及空间 %s\n' "$AUTHOR_SETUP_ADMIN"
    label='原站激活码' ;;
  *) exit 1 ;;
esac
printf '签发给 %s 的%s，上一次同用途凭据将失效。\n' "$email" "$label"
read -r -p '核对无误后输入 ISSUE：' action
[[ "$action" == ISSUE ]] || exit 0
code="$(node -p "require('node:crypto').randomBytes(16).toString('base64url')")"
digest="$(printf %s "$code" | sha256sum | cut -d' ' -f1)"
[[ "$digest" =~ ^[a-f0-9]{64}$ ]] || exit 1
result="$(query_sql <<SQL
SELECT public.issue_origin_invite('$email','$digest',$ids);
SQL
)"
[[ "${result%%$'\n'*}" == t ]] || { echo '未签发，请核对用途、账号和空间。' >&2; exit 1; }
printf '%s（30 分钟内有效，仅在 Linux 原站输入）：%s\n' "$label" "$code"
