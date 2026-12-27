/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：通过真实回环传递 v2 测试帧，避免请求体和入口凭据进入报错信息。
 */

import { Hono } from "hono";
import type { CliChannel } from "@narrative-maestro/core";
import type { AppEnv } from "../../apps/api/src/types.ts";
import { requestContext } from "../../apps/api/src/middleware/request-context.ts";
import { onError } from "../../apps/api/src/middleware/error-handler.ts";
import { dynamicJsonBodyLimit } from "../../apps/api/src/middleware/json-body-limit.ts";
import { handleCliFrame } from "../../apps/api/src/routes/cli-session.ts";
import { randomBytes, createHash } from "node:crypto";
import { request } from "node:http";
import { createUuidV7, type CliAssistant } from "@narrative-maestro/shared";
import type { CliFixture } from "./cli-fixture.ts";

export const originHeaders = {
  Origin: "http://127.0.0.1:3000",
  "Sec-Fetch-Site": "same-origin"
};
export const previewPath = "/api/v1/cli-pair-previews";
export function entry(
  assistant: CliAssistant = "codex",
  mode: "foreground" | "independent" = "foreground",
  entryId = createUuidV7()
) {
  const key = randomBytes(32);
  const code = createHash("sha256").update("nm-pair-v2", "ascii").update(key).digest("base64url");
  const identity = { v: 2, session_id: createUuidV7(), proof: key.toString("base64url") };
  const frame = (op: string, payload: object = {}) => ({ ...identity, op, payload });
  const registration = { assistant, pair_code: code, entry_id: entryId, mode };
  const begin = frame("pair.begin", registration);
  const grant = {
    session_id: identity.session_id,
    pair_code: code,
    question: "独立问题",
    materials: [],
    allow: ["discussion"]
  };
  return { frame, begin, code, grant, identity, registration };
}

export interface Reply {
  status: number;
  body: unknown;
  cache: string | undefined;
}
export function local(
  f: CliFixture,
  frame: object | string,
  headers: Record<string, string> = { "X-Maestro-Version": "2" },
  path = "session"
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const data = Buffer.isBuffer(frame)
      ? frame
      : Buffer.from(typeof frame === "string" ? frame : JSON.stringify(frame));
    const req = request(
      f.origin + "/api/cli/v1/" + path,
      {
        method: "POST",
        agent: false,
        headers: { "Content-Type": "application/json", "Content-Length": data.length, ...headers }
      },
      (res) => {
        const bytes: Buffer[] = [];
        res.on("error", reject);
        res.on("data", (b: Buffer) => {
          bytes.push(b);
        });
        res.on("end", () => {
          const type = res.headers["content-type"];
          try {
            const body: unknown = type?.startsWith("application/json")
              ? JSON.parse(Buffer.concat(bytes).toString("utf8"))
              : null;
            resolve({ status: res.statusCode ?? 0, body, cache: res.headers["cache-control"] });
          } catch {
            reject(new Error("回环没有返回完整封套"));
          }
        });
      }
    );
    req.on("error", reject);
    req.end(data);
  });
}
export const grantKey = () => "cli.grant.create:" + createUuidV7();
export const catalogKey = () => "cli.catalog.authorize:" + createUuidV7();

export type Entry = ReturnType<typeof entry>;
export async function device(f: CliFixture, name: string, ...entries: Entry[]) {
  const deviceId = createUuidV7();
  await f.admin`INSERT INTO cli_devices(id,display_name,ssh_key_fingerprint) VALUES(${deviceId},${name},${"fixture-" + deviceId})`;
  return {
    deviceId,
    entries: entries.map(({ registration: r }) => ({ entryId: r.entry_id, assistant: r.assistant }))
  };
}

// 受信通道在服务端关联设备和审批过的入口。没有监听端口，没有设备身份请求头。
export function trusted(f: CliFixture, channel: NonNullable<CliChannel>) {
  const app = new Hono<AppEnv>();
  app.use("*", requestContext);
  app.onError(onError);
  const path = "/api/cli/v1/session";
  app.post(path, dynamicJsonBodyLimit, (c) => handleCliFrame(c, f.cliService, channel));
  return async (frame: object) => {
    const response = await app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(frame)
    });
    const body: unknown = await response.json();
    return { status: response.status, body };
  };
}
