/**
 * apps/api 运行时配置的统一校验层（TS 规范：环境变量禁止直接 process.env，必须走统一校验层）。
 * 用 zod 在启动边界把字符串校验/收窄成强类型 AppConfig。auth / session 是 HTTP 边界关切，故落 apps/api
 * （DB 连接配置另在 core/db/env.ts）。生产硬断言（dev 登录不得在生产启用）在此 parse 时抛错 → 启动失败。
 */
import { z } from "zod";

// 布尔环境变量：只认显式 "true" / "false"（缺省 → false）；避免 "0"/"" 被 Boolean() 误判。
const BoolFromEnv = z
  .enum(["true", "false"])
  .optional()
  .transform((v) => v === "true");

const EnvSchema = z
  .object({
    // #13 fail-closed：NODE_ENV 必填、无默认值。缺失或拼写错值（prod/staging 等）一律触发 z.enum 校验失败
    // → server.ts loadConfigOrExit 打印后 process.exit(1)，绝不静默回落 "development"。否则生产漏设 NODE_ENV
    // 会让 isProduction=false → cookie 无 Secure（明文 HTTP 可截获）+ 下方 dev-login 生产硬断言被架空。
    NODE_ENV: z.enum(["development", "test", "production"], {
      error:
        "必须显式设置 NODE_ENV=development|test|production（#13：不再默认 development，防生产 fail-open）"
    }),
    AUTH_DEV_CREDENTIALS_ENABLED: BoolFromEnv,
    DEV_AUTH_EMAIL: z.email().optional(),
    DEV_AUTH_PASSWORD: z.string().min(1).optional(),
    DEV_AUTH_NAME: z.string().min(1).optional(),
    SESSION_TTL_DAYS: z.coerce.number().int().positive().max(365).default(30)
  })
  .superRefine((env, ctx) => {
    // 生产硬断言（§1.3a）：生产环境绝不允许 dev 登录开关开启——检测到即校验失败 → 启动失败，而非降级。
    if (env.NODE_ENV === "production" && env.AUTH_DEV_CREDENTIALS_ENABLED) {
      ctx.addIssue({
        code: "custom",
        message: "生产环境不得启用 AUTH_DEV_CREDENTIALS_ENABLED"
      });
    }
    // dev 登录开启时必须配齐凭证，否则登录端点不可用却假装可用。
    if (
      env.AUTH_DEV_CREDENTIALS_ENABLED &&
      (env.DEV_AUTH_EMAIL === undefined || env.DEV_AUTH_PASSWORD === undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "启用 dev 登录需同时配置 DEV_AUTH_EMAIL 与 DEV_AUTH_PASSWORD"
      });
    }
  });

// dev 登录凭证：discriminated union——enabled 时 email/password 必有（类型层保证），disabled 时无凭证字段。
export type DevCredentials =
  | {
      readonly enabled: true;
      readonly email: string;
      readonly password: string;
      readonly name: string | null;
    }
  | { readonly enabled: false };

export interface AppConfig {
  readonly isProduction: boolean;
  readonly devCredentials: DevCredentials;
  readonly session: {
    readonly cookieName: string;
    readonly csrfCookieName: string;
    readonly ttlMs: number;
    readonly secure: boolean; // 生产置 Secure（仅 HTTPS 下发）
  };
}

const SESSION_COOKIE_NAME = "nm.session";
const CSRF_COOKIE_NAME = "nm.csrf";

export function loadAppConfig(source: Readonly<Record<string, string | undefined>>): AppConfig {
  const env = EnvSchema.parse({
    NODE_ENV: source["NODE_ENV"],
    AUTH_DEV_CREDENTIALS_ENABLED: source["AUTH_DEV_CREDENTIALS_ENABLED"],
    DEV_AUTH_EMAIL: source["DEV_AUTH_EMAIL"],
    DEV_AUTH_PASSWORD: source["DEV_AUTH_PASSWORD"],
    DEV_AUTH_NAME: source["DEV_AUTH_NAME"],
    SESSION_TTL_DAYS: source["SESSION_TTL_DAYS"]
  });
  const isProduction = env.NODE_ENV === "production";
  // superRefine 已保证 enabled 时 email/password 必有，这里收窄成 union 的 enabled 分支。
  const devCredentials: DevCredentials =
    env.AUTH_DEV_CREDENTIALS_ENABLED &&
    env.DEV_AUTH_EMAIL !== undefined &&
    env.DEV_AUTH_PASSWORD !== undefined
      ? {
          enabled: true,
          email: env.DEV_AUTH_EMAIL,
          password: env.DEV_AUTH_PASSWORD,
          name: env.DEV_AUTH_NAME ?? null
        }
      : { enabled: false };
  return {
    isProduction,
    devCredentials,
    session: {
      cookieName: SESSION_COOKIE_NAME,
      csrfCookieName: CSRF_COOKIE_NAME,
      ttlMs: env.SESSION_TTL_DAYS * 24 * 60 * 60 * 1000,
      secure: isProduction
    }
  };
}
