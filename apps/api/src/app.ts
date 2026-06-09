import { Hono } from "hono";

import { onError } from "./middleware/error-handler.ts";
import { requestContext } from "./middleware/request-context.ts";
import type { AppEnv } from "./types.ts";

export const app = new Hono<AppEnv>();

// 管线第一道（§4.1）：request-context（request_id / trace_id / 请求级 logger）。
// auth-boundary / csrf 占位留 A.10；service facade 留 A.07；业务 endpoint + wire↔domain mapper 留 A.08。
app.use("*", requestContext);

// healthz 保持裸 { ok, service }，不走业务 envelope（基础设施健康检查，§4.3）。
app.get("/healthz", (c) =>
  c.json({
    ok: true,
    service: "narrative-maestro-api"
  })
);

// 全局错误兜底（管线最后一道）：AppError → ErrorResponse，未预期错误 → system.unknown 500（不泄露内部）。
app.onError(onError);
