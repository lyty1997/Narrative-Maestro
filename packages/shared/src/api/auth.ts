/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义认证的共享 wire schema、DTO 与输入边界。
 */

/**
 * Auth DTO（wire）。对齐 `docs/backend/api/m1-api-contract.md §8.1a`。
 *
 * 注意：`TenantContext` 不在这里——它是服务端内部上下文（非 wire DTO，前端不接收），
 * 真相源在 `@narrative-maestro/core` 的 context.ts（详见 m1-api-contract §8.1 指针）。
 */
import { z } from "zod";

import { UuidSchema } from "./common.ts";

// 前端通过 GET /api/v1/auth/me 拿当前 user / tenant / feature flags（不解析 session cookie）。
export const AuthMeResponseSchema = z.object({
  user: z.object({
    id: UuidSchema,
    name: z.string().nullable(),
    email: z.string(),
    image: z.string().nullable(),
    timezone: z.string()
  }),
  tenant: z.object({
    id: UuidSchema,
    name: z.string(),
    role: z.literal("owner"),
    plan: z.literal("free")
  }),
  // M1 三个可开关能力位（graph_builder / stylist / import_analysis）。
  features: z.object({
    graph_builder: z.boolean(),
    stylist: z.boolean(),
    import_analysis: z.boolean()
  })
});
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>;
