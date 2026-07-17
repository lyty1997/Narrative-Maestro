/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证API 路由辅助函数的 API 或外部适配集成边界。
 */

/** 通用分页 query 边界：limit 必须完整解析为正十进制整数，合法大值才 clamp。 */
import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import { AppError } from "../../apps/api/src/lib/app-error.ts";
import { parsePageQuery } from "../../apps/api/src/lib/route-helpers.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";

function buildApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.get("/", (c) => {
    try {
      return c.json(parsePageQuery(c, { defaultLimit: 20, maxLimit: 50 }).query);
    } catch (err) {
      if (err instanceof AppError) return c.json({ error_code: err.code }, 400);
      throw err;
    }
  });
  return app;
}

describe("parsePageQuery limit", () => {
  it.each([
    [undefined, 20],
    ["1", 1],
    ["020", 20],
    ["50", 50],
    ["100", 50]
  ])("limit=%s → %i", async (raw, expected) => {
    const query = raw === undefined ? "" : `?limit=${raw}`;
    const response = await buildApp().request(`/${query}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ limit: expected });
  });

  it.each(["20junk", "1e2", "1.5", "", "abc", "0", "-1", "+1", "9007199254740992"])(
    "limit=%s → request.validation_failed",
    async (raw) => {
      const response = await buildApp().request(`/?limit=${encodeURIComponent(raw)}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error_code: "request.validation_failed" });
    }
  );
});
