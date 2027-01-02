/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 Auth feature 的 typed auth/me、dev-login 与 logout endpoint 及 capability wrapper。
 */

import { AuthMeResponseSchema, UuidSchema, type AuthMeResponse } from "@narrative-maestro/shared";
import { z } from "zod";
import { OriginActivateSchema, OriginLoginSchema, OriginRegisterSchema } from "@narrative-maestro/shared";
import { isWorkbench } from "../../api/workbench.ts";

import {
  defineEndpoint,
  requestAuthLifecycleJson,
  requestAuthReconcileJson,
  requestJson,
  type RequestContext
} from "../../api/client.ts";
import type { AuthTransitionCapability } from "../../api/auth-epoch.ts";

export const DevCredentialsSchema = z
  .object({
    email: z.email(),
    password: z.string().min(1)
  })
  .strict();

export const BrowserCredentialsSchema = DevCredentialsSchema.extend({
  setup_code: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{22}$/u)
    .optional()
});
export const LocalLoginSchema = z.union([
  DevCredentialsSchema,
  OriginLoginSchema.extend({ origin: z.literal("login") }),
  OriginRegisterSchema.extend({ origin: z.literal("register") }),
  OriginActivateSchema.extend({ origin: z.literal("activate") })
]);
export type DevCredentials = Readonly<
  z.infer<typeof BrowserCredentialsSchema> | z.infer<typeof LocalLoginSchema>
>;

const EmptyRequestSchema = z.object({}).strict();
const DevLoginResponseSchema = z.object({ user_id: UuidSchema }).strict();
const LogoutResponseSchema = z.object({ ok: z.literal(true) }).strict();

export const authMeEndpoint = defineEndpoint({
  method: "GET",
  path: () => "/api/v1/auth/me",
  requestSchema: EmptyRequestSchema,
  responseSchema: AuthMeResponseSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

export const devLoginEndpoint = defineEndpoint({
  method: "POST",
  path: () => "/api/auth/dev-login",
  requestSchema: DevCredentialsSchema,
  body: (request) => request,
  responseSchema: DevLoginResponseSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

const originEndpoint = defineEndpoint({
  method: "POST",
  path: (input) =>
    "invite_code" in input
      ? "/api/auth/register"
      : "activation_code" in input
        ? "/api/auth/origin-activate"
        : "/api/auth/origin-login",
  requestSchema: z.union([OriginLoginSchema, OriginRegisterSchema, OriginActivateSchema]),
  body: (input) => input,
  responseSchema: DevLoginResponseSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});
const workbenchLoginEndpoint = defineEndpoint({
  method: "POST",
  path: () => "/api/auth/login",
  requestSchema: BrowserCredentialsSchema,
  body: (request) => request,
  responseSchema: DevLoginResponseSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});
export const logoutEndpoint = defineEndpoint({
  method: "POST",
  path: () => "/api/auth/logout",
  requestSchema: EmptyRequestSchema,
  body: () => undefined,
  responseSchema: LogoutResponseSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

export async function fetchCurrentAuthSession(context: RequestContext): Promise<AuthMeResponse> {
  const response = await requestJson(authMeEndpoint, { input: {}, context });
  return response.data;
}

export async function submitDevLogin(
  credentials: DevCredentials,
  context: RequestContext,
  capability: AuthTransitionCapability
): Promise<void> {
  if ("origin" in credentials) {
    const { origin: mode, ...input } = credentials;
    if (
      isWorkbench() ||
      (mode === "register") !== "invite_code" in input ||
      (mode === "activate") !== "activation_code" in input
    )
      throw Error("原站登录入口不可用");
    await requestAuthLifecycleJson(originEndpoint, { input, context }, capability);
  } else if (isWorkbench())
    await requestAuthLifecycleJson(workbenchLoginEndpoint, { input: credentials, context }, capability);
  else await requestAuthLifecycleJson(devLoginEndpoint, { input: credentials, context }, capability);
}

export async function submitLogout(
  context: RequestContext,
  capability: AuthTransitionCapability
): Promise<void> {
  await requestAuthLifecycleJson(logoutEndpoint, { input: {}, context }, capability);
}

export async function reconcileCurrentAuthSession(
  context: RequestContext,
  capability: AuthTransitionCapability
): Promise<AuthMeResponse> {
  const response = await requestAuthReconcileJson(authMeEndpoint, { input: {}, context }, capability);
  return response.data;
}
