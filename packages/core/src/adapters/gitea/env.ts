/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：解析并校验 Gitea adapter 所需环境配置。
 */

/**
 * Gitea 适配器环境变量的统一校验层（§5.3 + TS 规范「环境变量禁止直接 process.env，必须走统一校验层」）。
 *
 * 角色：章节正文走 Gitea 仓库存储（git-governance §1）。本 loader 把启动期的 Gitea 连接配置（base URL +
 * 平台 admin token + 承载 org）在系统边界用 zod 校验/收窄成强类型 GiteaConfig；调用方（apps/api container）
 * 把 process.env 整包传进来，让 process.env 的读取只发生在边界、且必经校验。
 *
 * token 必填：M1 建项目（POST /projects）要同步建仓，没有 token 就建不了仓——故启动期 fail-fast（缺 token
 * 直接 ZodError → 拒绝启动），与本项目「生产硬断言、绝不降级」的哲学一致，而不是等到第一次建仓才炸。
 */
import { z } from "zod";

import type { GiteaConfig } from "./client.ts";

// Gitea base URL 校验：必须是可解析的 http(s):// 串（dev 默认 http://127.0.0.1:3001）。
const HttpUrlSchema = z
  .string()
  .min(1)
  .refine(
    (value) => {
      try {
        const protocol = new URL(value).protocol;
        return protocol === "http:" || protocol === "https:";
      } catch {
        // 无法被 URL 解析 → 视为非法（转成校验失败，不静默吞）。
        return false;
      }
    },
    { message: "必须是可解析的 http:// 或 https:// URL" }
  );

export const GiteaEnvSchema = z.object({
  GITEA_BASE_URL: HttpUrlSchema,
  // 平台 admin 个人访问令牌（gitea-init.sh 注入）；脱敏由日志层 redact 兜底，绝不进响应体。
  GITEA_ADMIN_TOKEN: z.string().min(1),
  // 承载所有仓库的 org（git-governance §1：owner = nm-platform）。缺省 nm-platform。
  GITEA_ORG: z.string().min(1).default("nm-platform"),
  // 单次 HTTP 超时（毫秒）；缺省 10s。coerce 容忍「环境变量天然是字符串」。
  GITEA_TIMEOUT_MS: z.coerce.number().int().positive().max(120_000).optional()
});

export type GiteaEnv = z.infer<typeof GiteaEnvSchema>;

/**
 * 从环境变量来源（通常是 process.env）校验并构造 GiteaConfig。
 * 校验失败抛 zod ZodError（由上层 apps/api 启动流程捕获并打印缺失/非法项）。
 */
export function loadGiteaConfigFromEnv(source: Readonly<Record<string, string | undefined>>): GiteaConfig {
  const env = GiteaEnvSchema.parse({
    GITEA_BASE_URL: source["GITEA_BASE_URL"],
    GITEA_ADMIN_TOKEN: source["GITEA_ADMIN_TOKEN"],
    GITEA_ORG: source["GITEA_ORG"],
    GITEA_TIMEOUT_MS: source["GITEA_TIMEOUT_MS"]
  });
  return {
    baseUrl: env.GITEA_BASE_URL,
    token: env.GITEA_ADMIN_TOKEN,
    org: env.GITEA_ORG,
    // exactOptionalPropertyTypes：可选属性「要么不存在，要么是确定值」，故条件展开而非赋 undefined。
    ...(env.GITEA_TIMEOUT_MS !== undefined ? { timeoutMs: env.GITEA_TIMEOUT_MS } : {})
  };
}
