/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：解析并校验 API 服务运行所需的环境配置。
 */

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

// HTTP server 监听端口缺省值（#46：从 server.ts 手写 readPort 收编到 zod，此处为单一真相源）。
const DEFAULT_API_PORT = 3002;

const EnvSchema = z
  .object({
    // #13 fail-closed：NODE_ENV 必填、无默认值。缺失或拼写错值（prod/staging 等）一律触发 z.enum 校验失败
    // → server.ts loadConfigOrExit 打印后 process.exit(1)，绝不静默回落 "development"。否则生产漏设 NODE_ENV
    // 会让 isProduction=false → cookie 无 Secure（明文 HTTP 可截获）+ 下方 dev-login 生产硬断言被架空。
    NODE_ENV: z.enum(["development", "test", "production"], {
      error:
        "必须显式设置 NODE_ENV=development|test|production（#13：不再默认 development，防生产 fail-open）"
    }),
    AUTHOR_SETUP_ADMIN: z
      .string()
      .regex(/^[0-9a-f-]{36}:[0-9a-f-]{36}$/u)
      .optional(),
    AUTH_DEV_CREDENTIALS_ENABLED: BoolFromEnv,
    SELF_HOSTED_ORIGIN: z
      .string()
      .refine((s) => {
        const url = URL.parse(s);
        return (
          url?.origin === s &&
          ((url.protocol === "https:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) ||
            (url.protocol === "http:" && url.hostname === "localhost"))
        );
      }, "原站只接受固定的本机安全来源")
      .optional(),
    SELF_HOSTED_PAIRING_ENABLED: BoolFromEnv,
    LOCAL_CLI_ENABLED: BoolFromEnv,
    DEV_AUTH_EMAIL: z.email().optional(),
    DEV_AUTH_PASSWORD: z.string().min(1).optional(),
    DEV_AUTH_NAME: z.string().min(1).optional(),
    SESSION_TTL_DAYS: z.coerce.number().int().positive().max(365).default(30),
    // #46：HTTP 监听端口纳入 zod（此前 server.ts 直读 process.env['PORT'] 手写校验，违「禁止直接 process.env」）。
    // coerce 用 Number() 比原 parseInt 更严：非纯数字（如 "3002abc"）会 NaN → 抛，不再宽松截断（fail-closed）。
    // 缺省沿用 3002；范围 1..65535，越界即启动失败而非静默降级。
    PORT: z.coerce.number().int().min(1).max(65_535).default(DEFAULT_API_PORT)
  })
  .superRefine((env, ctx) => {
    if (
      (env.SELF_HOSTED_ORIGIN &&
        (env.NODE_ENV !== "production" || process.platform !== "linux" || env.LOCAL_CLI_ENABLED)) ||
      (env.SELF_HOSTED_PAIRING_ENABLED && !env.SELF_HOSTED_ORIGIN)
    ) {
      ctx.addIssue({ code: "custom", message: "原站只允许 Linux 自部署生产实例，禁止混用开发协作开关" });
    }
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
  readonly selfHostedOrigin?: string;
  readonly selfHostedPairing?: boolean;
  readonly authorSetupAdmin?: string;
  readonly isProduction: boolean;
  readonly localCliEnabled: boolean;
  // HTTP server 监听端口（#46：由 zod 校验后的强类型，server.ts 直接用，不再自读 process.env）。
  readonly port: number;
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
    AUTHOR_SETUP_ADMIN: source["AUTHOR_SETUP_ADMIN"],
    SELF_HOSTED_ORIGIN: source["SELF_HOSTED_ORIGIN"],
    SELF_HOSTED_PAIRING_ENABLED: source["SELF_HOSTED_PAIRING_ENABLED"],
    NODE_ENV: source["NODE_ENV"],
    LOCAL_CLI_ENABLED: source["LOCAL_CLI_ENABLED"],
    AUTH_DEV_CREDENTIALS_ENABLED: source["AUTH_DEV_CREDENTIALS_ENABLED"],
    DEV_AUTH_EMAIL: source["DEV_AUTH_EMAIL"],
    DEV_AUTH_PASSWORD: source["DEV_AUTH_PASSWORD"],
    DEV_AUTH_NAME: source["DEV_AUTH_NAME"],
    SESSION_TTL_DAYS: source["SESSION_TTL_DAYS"],
    PORT: source["PORT"]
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
    ...(env.SELF_HOSTED_ORIGIN
      ? { selfHostedOrigin: env.SELF_HOSTED_ORIGIN, selfHostedPairing: env.SELF_HOSTED_PAIRING_ENABLED }
      : {}),
    ...(env.AUTHOR_SETUP_ADMIN ? { authorSetupAdmin: env.AUTHOR_SETUP_ADMIN } : {}),
    isProduction,
    localCliEnabled: !isProduction && env.LOCAL_CLI_ENABLED,
    port: env.PORT,
    devCredentials,
    session: {
      cookieName: SESSION_COOKIE_NAME,
      csrfCookieName: CSRF_COOKIE_NAME,
      ttlMs: env.SESSION_TTL_DAYS * 24 * 60 * 60 * 1000,
      secure: isProduction
    }
  };
}
