/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在系统边界校验并构造共享 Valkey 连接配置。
 */

import { z } from "zod";

import type { ValkeyConfig } from "./client.ts";

const ValkeyUrlSchema = z.url().superRefine((value, ctx) => {
  const protocol = new URL(value).protocol;
  if (protocol !== "redis:" && protocol !== "rediss:") {
    ctx.addIssue({ code: "custom", message: "VALKEY_URL 仅允许 redis:// 或 rediss://" });
  }
});

const ValkeyEnvSchema = z.object({
  VALKEY_URL: ValkeyUrlSchema
});

export function loadValkeyConfigFromEnv(source: Readonly<Record<string, string | undefined>>): ValkeyConfig {
  const env = ValkeyEnvSchema.parse({ VALKEY_URL: source["VALKEY_URL"] });
  return { url: env.VALKEY_URL };
}
