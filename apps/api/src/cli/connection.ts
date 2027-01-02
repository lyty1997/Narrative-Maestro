/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对 SSH 连接与委托的生命周期，原帧原字节交给本机同一组业务校验。
 */

import { Hono } from "hono";
import { enrollment } from "@narrative-maestro/core";
import { sharedEntries } from "@narrative-maestro/core/pairing/endpoint";
import type { CliService } from "@narrative-maestro/core";
import { CliBeginPayloadSchema, type SshDevice } from "@narrative-maestro/shared";
import { checkingDevice } from "./device.ts";
import { AppError } from "../lib/app-error.ts";
import { onError } from "../middleware/error-handler.ts";
import { dynamicJsonBodyLimit } from "../middleware/json-body-limit.ts";
import { requestContext } from "../middleware/request-context.ts";
import { handleCliFrame, type CliChannelResolver } from "../routes/cli-session.ts";
import type { AppEnv } from "../types.ts";

const path = "/api/cli/v1/session";

export function writingConnection(
  service: CliService,
  signal: AbortSignal,
  lookup: () => SshDevice | undefined
): (input: Buffer) => Promise<{ body: Buffer; finish: boolean }> {
  const app = new Hono<AppEnv>();
  const checking = checkingDevice(service, lookup);
  app.use("*", requestContext);
  app.onError(onError);
  let foreground: string | undefined;
  let finished = false;
  const resolve: CliChannelResolver = async ({ v, op, session_id, payload }) => {
    const current = lookup();
    if (!current || (foreground !== undefined && foreground !== session_id))
      throw new AppError("cli.grant_invalid");
    // 共享登记只允许使用按书批准的 v3 分次协议，旧帧不能代领共享权限。
    const registration = enrollment(current);
    if (v === 2 && registration && sharedEntries(registration.request.data))
      throw new AppError("cli.grant_invalid");
    // 新通道上的首个业务请求只允许独立委托。前台必须在同一条连接上先登记再使用。
    // 退出有专属的原证明与短时回执核对，不能通过普通委托的未结束检查查回。
    const recovering = foreground === undefined && op !== "pair.begin" && op !== "auth.logout";
    const id = await service.pairing.connectedDevice(current.fingerprint, recovering ? session_id : null);
    if (
      id !== current.deviceId ||
      (current.enrollment && (await service.pairing.pendingDevices([current]))?.length !== 0)
    )
      throw new AppError("cli.grant_invalid");
    const original = foreground;
    if (v === 2 && op === "pair.begin") {
      const begin = CliBeginPayloadSchema.safeParse(payload);
      if (begin.success && begin.data.mode === "foreground") foreground = session_id;
      else if (original) throw new AppError("cli.grant_invalid");
    }
    return { deviceId: id, entries: current.entries, ...(original && { foregroundSession: original }) };
  };
  // 仅在内存中匹配这一路由。远端没有 HTTP 连接，不能指定路径、请求头或入口身份。
  app.post(path, dynamicJsonBodyLimit, async (c) => {
    if (!foreground) {
      const checked = await checking.handle(c);
      if (checked) return checked;
    }
    return handleCliFrame(c, service, resolve);
  });
  return async (input) => {
    if (finished) throw new Error("连接已经结束");
    const activating = checking.started();
    const first = foreground === undefined;
    const response = await app.request(path, {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json", "Content-Length": String(input.byteLength) },
      body: new Uint8Array(input)
    });
    finished = checking.started()
      ? activating || response.status !== 200
      : foreground === undefined || (first && response.status !== 201) || response.status === 401;
    return { body: Buffer.from(await response.arrayBuffer()), finish: finished };
  };
}
