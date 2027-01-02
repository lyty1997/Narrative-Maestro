#!/usr/bin/env bash
# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：管理员在写作机本机终端为已有作者签发首次设置码，只将摘要传给数据库。
set +x
set -euo pipefail
umask 077
if [[ ! -t 0 || ! -t 1 || -n "${SSH_CLIENT:-}${SSH_CONNECTION:-}${SSH_TTY:-}" ]]; then
  echo '请在写作机本机管理员终端运行。' >&2
  exit 1
fi
cd "$(dirname "${BASH_SOURCE[0]}")/.."
source scripts/lib/env-file.sh
source_private_env_file ./.env
source scripts/lib/migration-psql.sh
read -r -p '已有作者邮箱：' email
[[ "$email" =~ ^[a-zA-Z0-9._+%-]+@[a-zA-Z0-9.-]+$ ]] || exit 1
target="$(query_sql <<SQL
SELECT u.id::text || ' ' || m.tenant_id::text || ' ' || coalesce(a.setup_version::text,'none')
FROM public.users u JOIN public.tenant_members m ON m.user_id=u.id AND m.role='owner'
LEFT JOIN public.web_author_credentials a ON a.tenant_id=m.tenant_id AND a.user_id=u.id
WHERE u.email='$email' AND a.password_digest IS NULL;
SQL
)"
if [[ ! "$target" =~ ^([0-9a-f-]{36})\ ([0-9a-f-]{36})\ (none|[0-9a-f-]{36})$ ]]; then
  echo '账号已设密或未找到唯一的已有作者和工作空间。' >&2
  exit 1
fi
account="${BASH_REMATCH[1]}"
tenant="${BASH_REMATCH[2]}"
prior="${BASH_REMATCH[3]}"
printf '作者 %s，工作空间 %s。签发会使上次未使用的设置码失效。\n' "$email" "$tenant"
read -r -p '输入 ISSUE 确认：' choice
[[ "$choice" == ISSUE ]] || exit 0
code="$(node -p "require('node:crypto').randomBytes(16).toString('base64url')")"
digest="$(printf %s "$code" | sha256sum | cut -d' ' -f1)"
[[ "$digest" =~ ^[0-9a-f]{64}$ ]] || exit 1
issued="$(query_sql <<SQL
WITH checked AS MATERIALIZED (
  SELECT id FROM public.users WHERE id='$account' AND email='$email' FOR SHARE
)
SELECT 'ok' FROM checked u CROSS JOIN LATERAL
  public.issue_author_setup('$tenant',u.id,nullif('$prior','none')::uuid,'$digest');
SQL
)"
if [[ "${issued%%$'\n'*}" != ok ]]; then
  echo '未签发。账号可能已经设密或归属发生变化。' >&2
  exit 1
fi
printf '一次性设置码（30 分钟内有效，仅在本人工作台输入）：%s\n' "$code"
