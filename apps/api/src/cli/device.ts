/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在首帧按登记公钥核对公开设备，同一连接上仅允许再激活一次。
 */

import { activateRegistered } from "./activation.ts";
import type { Context } from "hono";
import { enrollment, transfer, type CliService } from "@narrative-maestro/core";
import { DEVICE_BYTES, DeviceCheckSchema, type SshDevice } from "@narrative-maestro/shared";
import { AppError } from "../lib/app-error.ts";
import { ok } from "../lib/response.ts";
import type { AppEnv } from "../types.ts";

function invalid(): never {
  throw new AppError("cli.grant_invalid");
}
function malformed(): never {
  throw new AppError("request.validation_failed");
}

// 普通帧沿用原解析，设备帧一旦选中即不再进入业务派发。
export function checkingDevice(service: CliService, lookup: () => SshDevice | undefined) {
  let tested: string | undefined;
  async function handle(c: Context<AppEnv>): Promise<Response | undefined> {
    const raw = Buffer.from(await c.req.arrayBuffer());
    if (!tested) {
      let value: unknown;
      try {
        value = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      if (
        !value ||
        typeof value !== "object" ||
        !("op" in value) ||
        (value.op !== "device.test" && value.op !== "device.activate")
      )
        return;
    }
    if (raw.length > DEVICE_BYTES)
      throw new AppError("request.body_too_large", { params: { max_bytes: DEVICE_BYTES } });
    if (raw.includes(10) || raw.includes(13)) malformed();
    let input;
    try {
      input = transfer(raw, DeviceCheckSchema).data;
    } catch {
      malformed();
    }
    const current = lookup();
    if (!current) invalid();
    const record = enrollment(current);
    if (
      input.request_id !== record?.request.data.request_id ||
      input.request_sha256 !== record.request.sha256 ||
      input.answer_sha256 !== record.answer.sha256
    )
      invalid();
    const match = JSON.stringify(current);
    if (tested === undefined) {
      if (
        input.op !== "device.test" ||
        !(await service.pairing.pendingDevices([current])) ||
        JSON.stringify(lookup()) !== match
      )
        invalid();
      tested = match;
      return ok(c, { v: 2, host_key: record.answer.data.host_key });
    }
    if (
      input.op !== "device.activate" ||
      tested !== match ||
      !(await activateRegistered(service, current)) ||
      JSON.stringify(lookup()) !== match
    )
      invalid();
    return ok(c, { activated: true });
  }
  return { handle, started: () => tested !== undefined };
}
