/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：新进程只为已登记入口请求一次前台配对，退出即销毁内存证明。
 */

import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  CliBeginPayloadSchema,
  CliPairPendingSchema,
  CliSessionStatusSchema,
  createUuidV7,
  UuidSchema
} from "@narrative-maestro/shared";
import { commands } from "../maestro/commands.ts";
import { lines } from "../maestro/input.ts";
import { sendFrame, type FailureResult } from "../maestro/transport.ts";
import { EntryChanged, requireCurrent } from "./files.ts";
import type { Registration } from "./package.ts";

const meta = z.strictObject({ request_id: UuidSchema, trace_id: UuidSchema });
interface Session {
  registration: Registration;
  port: number;
  signal: AbortSignal;
  session_id: string;
  secret: Buffer;
}
async function request<T>(
  session: Session,
  op: "pair.begin" | "status",
  payload: unknown,
  schema: z.ZodType<T>
): Promise<T | FailureResult> {
  const { secret, session_id, port, signal } = session;
  requireCurrent(session.registration);
  const body = JSON.stringify({ v: 2, op, session_id, proof: secret.toString("base64url"), payload });
  const result = await sendFrame(
    { body, port, signal, success: op === "pair.begin" ? 201 : 200, limit: 65536 },
    z.strictObject({ data: schema, meta })
  );
  requireCurrent(session.registration);
  return "error_code" in result ? result : result.data;
}

function print(line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(line + "\n", (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}
export async function foreground(registration: Registration, jsonl: boolean): Promise<number> {
  const { entry } = registration;
  if (!entry.target) throw new Error("未选择本机写作机");
  const controller = new AbortController();
  const session = {
    registration,
    port: entry.target.port,
    session_id: createUuidV7(),
    secret: randomBytes(32),
    signal: controller.signal
  };
  const stop = (): void => {
    controller.abort();
    process.stdin.destroy();
  };
  const idle = setTimeout(stop, 15 * 60000);
  const end = setTimeout(stop, 8 * 3600000);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.stdout.once("error", stop);
  const write = async (value: unknown, label: string): Promise<void> =>
    print(jsonl ? JSON.stringify(value) : label);
  try {
    const pair_code = createHash("sha256")
      .update("nm-pair-v2", "ascii")
      .update(session.secret)
      .digest("base64url");
    const payload = CliBeginPayloadSchema.parse({
      assistant: entry.assistant,
      entry_id: entry.entry_id,
      mode: "foreground",
      pair_code
    });
    const pair = await request(session, "pair.begin", payload, CliPairPendingSchema);
    if ("error_code" in pair) {
      await write(pair, "写作机未接受配对，请检查版本和入口。");
      return 1;
    }
    if (
      pair.pair_code !== pair_code ||
      pair.session_id !== session.session_id ||
      Date.parse(pair.pending_until) <= Date.now()
    )
      throw new Error("配对确认无效");
    await write(
      { pair_code },
      "本次配对码：" +
        pair_code +
        "\n仅在作品网页核对。宿主可能保存记录或将共享内容发送给模型。输入 status 核对，exit 退出。"
    );
    for await (const command of commands(lines(process.stdin), jsonl ? null : { print })) {
      idle.refresh();
      if ("error_code" in command) {
        await write(command, "请核对输入。");
        continue;
      }
      if (command.op === "exit") {
        await write({ ok: true }, "已退出本次前台，请在网页核对授权。");
        break;
      }
      if (command.op !== "status") {
        await write({ error_code: "request.validation_failed" }, "当前版本仅支持配对、status 和 exit。");
        continue;
      }
      const result = await request(session, "status", {}, CliSessionStatusSchema);
      if ("error_code" in result) {
        await write(result, "请在网页核对授权。");
        break;
      }
      if ("binding" in result) {
        const { binding } = result;
        if (
          binding.session_id !== session.session_id ||
          binding.assistant !== entry.assistant ||
          binding.mode !== "foreground"
        )
          throw new Error("委托不符");
        await write(result, "已授权，有效期至 " + result.expires_at);
      } else await write(result, "等待作者在网页确认，有效期至 " + result.pending_until);
    }
    return 0;
  } catch (cause) {
    if (controller.signal.aborted) return 0;
    if (cause instanceof EntryChanged) {
      await write(
        { error_code: "cli.grant_invalid" },
        "原入口已更改或无法核对，请在网页核对操作后重新配对。"
      );
      return 1;
    }
    await write(
      { error_code: "system.dependency_unavailable" },
      "无法核对前台连接，请检查写作机版本和连接状态。"
    );
    return 1;
  } finally {
    clearTimeout(idle);
    clearTimeout(end);
    stop();
    session.secret.fill(0);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.stdout.off("error", stop);
  }
}
