import { Hono } from "hono";

import { onError } from "./middleware/error-handler.ts";
import { requestContext } from "./middleware/request-context.ts";
import type { AppEnv } from "./types.ts";

export const app = new Hono<AppEnv>();

// 管线第一道（§4.1）：request-context（request_id / trace_id / 请求级 logger）。
app.use("*", requestContext);

// ── 管线第二段占位（§4.1 全局顺序 / §4.3 占位决策）──────────────────────────────
// A.06 仅交付管线基础设施，下列各段按真实管线顺序在「requestContext 之后、onError 之前」依序插入：
//   1) auth-boundary —— 解析 session → TenantContext + ensureDefaultTenant（A.10 Auth.js）
//   2) csrf          —— 非 GET / HEAD 写请求校验（A.10）
//   3) zod parse path/query/body + wire→domain 映射 + operationType 标注（A.08）
//   4) service facade / UnitOfWork —— 幂等 begin/replay/complete/fail，request_hash 基于规范化 domain 量（A.07）
// 现阶段刻意不放空 noop middleware（避免每请求多一层空 dispatch 的死代码）；此注释即接手锚点。
// ─────────────────────────────────────────────────────────────────────────────

// healthz 保持裸 { ok, service }，不走业务 envelope（基础设施健康检查，§4.3）。
app.get("/healthz", (c) =>
  c.json({
    ok: true,
    service: "narrative-maestro-api"
  })
);

// 全局错误兜底（管线最后一道）：AppError → ErrorResponse，未预期错误 → system.unknown 500（不泄露内部）。
app.onError(onError);
