/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证环境配置校验的 API 或外部适配集成边界。
 */

/**
 * #13 loadAppConfig fail-closed 契约（纯单测，不连 PG / 不建 app）：
 * 守住「NODE_ENV 必填、误配置一律拒启动」这条安全姿态，防回归退回静默默认 development 的 fail-open。
 *
 * 覆盖：
 *   1) NODE_ENV 缺失 → 抛（原静默默认 development，是本 issue 的核心漏洞）
 *   2) NODE_ENV 拼写错值（prod/staging）→ 抛（z.enum 已 fail-closed，一并钉死）
 *   3) production → isProduction=true + cookie Secure=true（§6「生产强制 Secure」的可派生证据）
 *   4) development / test → isProduction=false + Secure=false（本地明文 HTTP 可用）
 *   5) 生产硬断言：production + dev 登录开关 → 抛（现在不可再被「漏设 NODE_ENV」绕过）
 *   6) dev 登录开关开但凭证不全 → 抛；凭证齐全 → devCredentials 收窄为 enabled 分支
 *   7) SESSION_TTL_DAYS 默认 30 天 → ttlMs 换算正确
 *   8) PORT（#46）：缺省 3002 / 合法值解析 / 非法值（0、负、越界、非数字）拒启动
 */
import { describe, expect, it } from "vitest";

import { loadAppConfig } from "../../apps/api/src/config/env.ts";

describe("#13 loadAppConfig fail-closed", () => {
  it("NODE_ENV 缺失 → 拒启动（不再静默默认 development）", () => {
    // 空 source：NODE_ENV=undefined → z.enum 校验失败 → 抛，携带 #13 自定义提示。
    expect(() => loadAppConfig({})).toThrow(/必须显式设置 NODE_ENV/);
  });

  it("NODE_ENV 拼写错值（prod/staging）→ 拒启动", () => {
    expect(() => loadAppConfig({ NODE_ENV: "prod" })).toThrow();
    expect(() => loadAppConfig({ NODE_ENV: "staging" })).toThrow();
  });

  it("production → isProduction=true 且 cookie Secure=true", () => {
    const config = loadAppConfig({ NODE_ENV: "production" });
    expect(config.isProduction).toBe(true);
    expect(config.session.secure).toBe(true);
  });

  it("development / test → isProduction=false 且 Secure=false（本地明文 HTTP 可用）", () => {
    for (const env of ["development", "test"] as const) {
      const config = loadAppConfig({ NODE_ENV: env });
      expect(config.isProduction).toBe(false);
      expect(config.session.secure).toBe(false);
    }
  });

  it("生产硬断言：production + AUTH_DEV_CREDENTIALS_ENABLED=true → 拒启动", () => {
    // 关键回归：NODE_ENV 必填后，这道断言不再能被「漏设 NODE_ENV → 回落 development」绕过。
    expect(() =>
      loadAppConfig({
        NODE_ENV: "production",
        AUTH_DEV_CREDENTIALS_ENABLED: "true",
        DEV_AUTH_EMAIL: "dev@example.com",
        DEV_AUTH_PASSWORD: "pw"
      })
    ).toThrow(/生产环境不得启用/);
  });

  it("dev 登录开关开但凭证不全 → 拒启动", () => {
    expect(() => loadAppConfig({ NODE_ENV: "development", AUTH_DEV_CREDENTIALS_ENABLED: "true" })).toThrow(
      /DEV_AUTH_EMAIL/
    );
  });

  it("dev 登录凭证齐全 → devCredentials 收窄为 enabled 分支", () => {
    const config = loadAppConfig({
      NODE_ENV: "development",
      AUTH_DEV_CREDENTIALS_ENABLED: "true",
      DEV_AUTH_EMAIL: "dev@example.com",
      DEV_AUTH_PASSWORD: "pw",
      DEV_AUTH_NAME: "Dev"
    });
    expect(config.devCredentials).toEqual({
      enabled: true,
      email: "dev@example.com",
      password: "pw",
      name: "Dev"
    });
  });

  it("SESSION_TTL_DAYS 默认 30 天 → ttlMs 换算正确", () => {
    const config = loadAppConfig({ NODE_ENV: "development" });
    expect(config.session.ttlMs).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("PORT 缺省 → 3002（#46：默认值单一真相源在 zod schema）", () => {
    const config = loadAppConfig({ NODE_ENV: "development" });
    expect(config.port).toBe(3002);
  });

  it("PORT 合法值 → coerce 成 number", () => {
    const config = loadAppConfig({ NODE_ENV: "development", PORT: "8080" });
    expect(config.port).toBe(8080);
  });

  it("PORT 非法值（0 / 负 / 越界 / 非数字）→ 拒启动（fail-closed，不静默降级）", () => {
    // z.coerce.number() 用 Number()：非纯数字 "abc"/"3002abc" → NaN → 抛（比原 parseInt 宽松截断更严）。
    for (const port of ["0", "-1", "70000", "abc", "3002abc"]) {
      expect(() => loadAppConfig({ NODE_ENV: "development", PORT: port })).toThrow();
    }
  });
});
