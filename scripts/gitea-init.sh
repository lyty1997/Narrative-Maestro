#!/usr/bin/env bash

# 作者：lyty1997（Vincent-lu）
# GitHub：https://github.com/lyty1997
# 文件摘要：幂等初始化开发 Gitea 管理员、平台 token 与组织。

# Gitea 开发实例 bootstrap（幂等）：建 admin 用户 → 生成平台 access token → 建承载 org → 写回 .env。
#
# 为什么需要：compose 起的 Gitea 装了 INSTALL_LOCK=true / DISABLE_REGISTRATION=true，没有 admin 用户、
# 没有 token。API 建项目（POST /projects 同步建仓）必须用一个平台 token，本脚本负责把它准备好并落进本机 .env。
# token 绝不写进 .env.example（仓库文件）；只写本机 .env。可重复执行：已存在的 user/org 跳过；.env 已有 token 则不重生成。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# shellcheck source=scripts/lib/env-file.sh
. "$ROOT_DIR/scripts/lib/env-file.sh"
ensure_private_env_file "$ROOT_DIR/.env" "$ROOT_DIR/.env.example"

set -a
source_private_env_file ./.env
set +a

: "${GITEA_ADMIN_USER:?GITEA_ADMIN_USER 未设置（见 .env.example）}"
: "${GITEA_ADMIN_PASSWORD:?GITEA_ADMIN_PASSWORD 未设置（见 .env.example）}"
: "${GITEA_ADMIN_EMAIL:?GITEA_ADMIN_EMAIL 未设置（见 .env.example）}"
GITEA_BASE_URL="${GITEA_BASE_URL:-http://127.0.0.1:3001}"
GITEA_ORG="${GITEA_ORG:-nm-platform}"

COMPOSE=(docker compose --env-file .env -f deploy/docker-compose.dev.yml)

# 1) 等 Gitea 健康（最多 60s）：/api/healthz 200 才继续，避免对未就绪实例发命令。
echo "等待 Gitea 健康检查（${GITEA_BASE_URL}/api/healthz）…"
for _ in $(seq 1 60); do
  if curl -fsS "${GITEA_BASE_URL}/api/healthz" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
if ! curl -fsS "${GITEA_BASE_URL}/api/healthz" >/dev/null 2>&1; then
  echo "[fatal] Gitea 60s 内未就绪，请先用 'pnpm dev:services' 启动服务并核对 GITEA_BASE_URL。" >&2
  exit 1
fi

# 2) 建 admin 用户（幂等）：已存在则跳过。rootless 镜像里以 git 用户跑 gitea CLI。
echo "确保 Gitea admin 用户 ${GITEA_ADMIN_USER} 存在…"
if "${COMPOSE[@]}" exec -T gitea gitea admin user list 2>/dev/null | awk '{print $2}' | grep -qx "$GITEA_ADMIN_USER"; then
  echo "  admin 用户已存在，跳过创建。"
else
  "${COMPOSE[@]}" exec -T gitea gitea admin user create \
    --username "$GITEA_ADMIN_USER" \
    --password "$GITEA_ADMIN_PASSWORD" \
    --email "$GITEA_ADMIN_EMAIL" \
    --admin --must-change-password=false
  echo "  admin 用户已创建。"
fi

# 3) 生成 access token（仅当 .env 尚无 token）：token 只能取一次，已有则不重生成。
if [[ -n "${GITEA_ADMIN_TOKEN:-}" ]]; then
  echo "GITEA_ADMIN_TOKEN 已在 .env，跳过生成。"
  TOKEN="$GITEA_ADMIN_TOKEN"
else
  echo "生成平台 access token（scopes: write:organization, write:repository）…"
  if ! TOKEN="$("${COMPOSE[@]}" exec -T gitea gitea admin user generate-access-token \
    --username "$GITEA_ADMIN_USER" \
    --token-name nm-api \
    --scopes write:organization,write:repository \
    --raw 2>/dev/null)"; then
    echo "[fatal] 生成 token 失败：很可能名为 'nm-api' 的 token 已存在（上次跑了一半）。" >&2
    echo "        请在 Gitea 设置里吊销旧 'nm-api' token 后重跑本脚本，或手填 GITEA_ADMIN_TOKEN 到 .env。" >&2
    exit 1
  fi
  TOKEN="$(printf '%s' "$TOKEN" | tr -d '[:space:]')"
  update_env_var_secure "$ROOT_DIR/.env" GITEA_ADMIN_TOKEN "$TOKEN"
  echo "  token 已生成并写回 .env。"
fi

# 4) 422 也可能是组织名非法。只有能回读同名私有组织，才能认作重复初始化。
# 使用标准输入传认证头，避免令牌进入 curl 的命令行参数。
gitea_api() {
  printf 'Authorization: token %s\n' "$TOKEN" | curl -sS --max-time 15 -H @- "$@"
}
echo "确保 org '${GITEA_ORG}' 存在…"
ORG_BODY="$(node -e 'console.log(JSON.stringify({username: process.argv[1], visibility: "private"}))' -- "$GITEA_ORG")"
ORG_STATUS="$(gitea_api -o /dev/null -w '%{http_code}' -X POST "${GITEA_BASE_URL}/api/v1/orgs" \
  -H 'content-type: application/json' \
  -d "$ORG_BODY")"
case "$ORG_STATUS" in
  201) echo "  org 已创建。" ;;
  422)
    org_path="$(node -e 'console.log(encodeURIComponent(process.argv[1]))' -- "$GITEA_ORG")"
    if [[ "$org_path" == "." || "$org_path" == ".." ]] ||
       ! gitea_api -w "\n%{http_code}" "${GITEA_BASE_URL}/api/v1/orgs/${org_path}" | node -e '
         try {
           const response = require("node:fs").readFileSync(0, "utf8");
           const org = JSON.parse(response.slice(0, -4));
           if (!response.endsWith("\n200") || org.username !== process.argv[1] || org.visibility !== "private")
             process.exitCode = 1;
         } catch { process.exitCode = 1; }
       ' -- "$GITEA_ORG"; then
      echo "[fatal] 创建组织返回 422，未能核实同名私有组织。请检查 GITEA_ORG、可见性和令牌权限。" >&2
      exit 1
    fi
    echo "  已核实同名私有组织，跳过创建。"
    ;;
  401)
    echo "[fatal] Gitea 拒绝令牌（401）。请核对目标实例与 GITEA_ADMIN_TOKEN，重置后的步骤见 README。" >&2
    exit 1
    ;;
  *)
    echo "[fatal] 建 org 返回意外状态 ${ORG_STATUS}（检查 token scopes / Gitea 状态）。" >&2
    exit 1
    ;;
esac

echo "Gitea bootstrap 完成：admin=${GITEA_ADMIN_USER} org=${GITEA_ORG}。"
