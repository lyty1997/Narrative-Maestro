/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按固定登记封装 v2 帧，核对原操作与授权，未知结果只准查原号。
 */

import { createHash } from "node:crypto";
import { z } from "zod";
import {
  CLI_FRAME_BYTES,
  cliExecutorMatches,
  CliBeginPayloadSchema,
  CliPairPendingSchema,
  CliGrantEndResultSchema,
  CliRenewStatusSchema,
  CliRenewChallengeSchema,
  CliRenewResultSchema,
  CliRenewChallengePayloadSchema,
  CliRenewConfirmPayloadSchema,
  type CliRenewChallengePayload,
  type CliRenewConfirmPayload,
  type CliReceipt
} from "@narrative-maestro/shared";
import { guardWrites } from "../maestro/receipts.ts";
import { checkScope, type Approved } from "./scope.ts";
import { meta, readResult, type Action, type Result } from "../maestro/results.ts";
import { sendFrame, readResponse, type FailureResult } from "../maestro/transport.ts";
import { closeSsh, connectSsh, type SshConnection } from "./ssh.ts";
import { requireCurrent } from "./files.ts";
import type { Registration } from "./package.ts";

export interface Session {
  readonly registration: Registration;
  readonly shared?: boolean;
  readonly ssh?: SshConnection;
  readonly signal: AbortSignal;
  readonly session_id: string;
  readonly secret: Buffer;
}
const limit = CLI_FRAME_BYTES;

export async function single<T>(session: Session, send: (channel: Session) => Promise<T>): Promise<T> {
  session.signal.throwIfAborted();
  if (session.registration.entry.target?.kind !== "ssh") return send(session);
  const ssh = connectSsh(session.registration, session.signal, () => undefined);
  try {
    return await send({ ...session, ssh });
  } finally {
    await closeSsh(ssh);
  }
}

async function request<T>(
  session: Session,
  op: "pair.begin" | "auth.logout" | "renew.challenge" | "renew.confirm" | Action["op"],
  payload: unknown,
  success: 200 | 201,
  schema: z.ZodType<T>
): Promise<T | FailureResult> {
  const { registration, session_id, signal, secret, ssh } = session;
  requireCurrent(registration);
  const body = JSON.stringify({
    v: session.shared ? 3 : 2,
    op,
    session_id,
    proof: secret.toString("base64url"),
    payload
  });
  if (
    Buffer.byteLength(body) > limit ||
    (op !== "submit" && Buffer.byteLength(JSON.stringify(payload)) > 32768)
  )
    return { error_code: "request.body_too_large" };
  const target = registration.entry.target;
  if (!target || (target.kind === "ssh") !== !!ssh) throw new Error("已登记的传输不可用");
  const max =
    op === "status" || op === "pair.begin" || op === "renew.challenge" || op === "renew.confirm"
      ? 65536
      : limit;
  const result = ssh
    ? readResponse(await ssh.exchange(body), schema, { limit: max })
    : await sendFrame({ body, port: target.port, signal, success, limit: max }, schema);
  requireCurrent(registration);
  return result;
}

export async function begin(session: Session, mode: "foreground" | "independent" = "foreground") {
  const { entry } = session.registration;
  const pair_code = createHash("sha256")
    .update("nm-pair-v2", "ascii")
    .update(session.secret)
    .digest("base64url");
  if (session.shared && (mode !== "independent" || !session.ssh)) throw new Error("分次通道不符");
  const payload = session.shared
    ? { pair_code, mode }
    : CliBeginPayloadSchema.parse({
        assistant: entry.assistant,
        entry_id: entry.entry_id,
        mode,
        pair_code
      });
  const response = await request(
    session,
    "pair.begin",
    payload,
    201,
    z.strictObject({ data: CliPairPendingSchema, meta })
  );
  if ("error_code" in response) return response;
  const pair = response.data;
  if (pair.pair_code !== pair_code || pair.session_id !== session.session_id) throw new Error("配对确认无效");
  return pair;
}

export async function logout(session: Session, operation_id: string) {
  const response = await request(
    session,
    "auth.logout",
    { operation_id },
    200,
    z.strictObject({ data: CliGrantEndResultSchema, meta })
  );
  return "error_code" in response ? response : response.data;
}

// 只供 Windows 本人提醒使用。没有公开到命令行，不得经本机回环转送。
export function renewalFrames(session: Session) {
  if (!session.ssh || session.registration.entry.target?.kind !== "ssh")
    throw new Error("本人确认需要已登记设备");
  async function send<T>(
    op: "status" | "renew.challenge" | "renew.confirm",
    payload: unknown,
    data: z.ZodType<T>
  ) {
    session.signal.throwIfAborted();
    const response = await request(session, op, payload, 200, z.strictObject({ data, meta }));
    return "error_code" in response ? response : response.data;
  }
  return {
    status: () => send("status", { for_renewal: true }, CliRenewStatusSchema),
    challenge: (input: CliRenewChallengePayload) =>
      send("renew.challenge", CliRenewChallengePayloadSchema.parse(input), CliRenewChallengeSchema),
    confirm: (input: CliRenewConfirmPayload) =>
      send("renew.confirm", CliRenewConfirmPayloadSchema.parse(input), CliRenewResultSchema)
  };
}

export async function runAction(session: Session, command: Action): Promise<Result> {
  const { op, ...payload } = command;
  const write = op === "submit" || op === "director.chat" || op === "director.reply";
  return readResult(command, 2, (schema) => request(session, op, payload, write ? 201 : 200, schema));
}

export function verifyExecutor(session: Session, result: CliReceipt): void {
  const { assistant } = session.registration.entry;
  if (
    "contribution_id" in result
      ? !cliExecutorMatches(assistant, "submit", result.executor)
      : result.operation === "cli.director.reply" &&
        !cliExecutorMatches(assistant, "director.reply", result.executor)
  )
    throw new Error("原操作署名不符");
}

export class CommandDeclined extends Error {}

export function actions(session: Session, pendingUntil: string) {
  const { assistant } = session.registration.entry;
  let active: Approved | undefined;
  function accept(status: Approved) {
    const { binding } = status;
    if (
      binding.session_id !== session.session_id ||
      !("assistant" in binding) ||
      binding.assistant !== assistant ||
      binding.mode !== "foreground"
    )
      throw new Error("委托不符");
    if (active) checkScope(active, status);
    active = status;
    return status;
  }
  return guardWrites(async (command) => {
    if (
      (command.op === "submit" || command.op === "director.reply") &&
      !cliExecutorMatches(assistant, command.op, command.executor)
    )
      return { error_code: "request.validation_failed" };
    if (active?.scope === "project" && "basis_id" in command && command.basis_id !== active.basis_id)
      return { error_code: "cli.basis_changed" };
    const result = await runAction(session, command);
    if ("error_code" in result) {
      if (result.error_code === "request.validation_failed")
        throw new CommandDeclined("写作机不接受新版命令");
      return result;
    }
    if ("state" in result && result.state === "pending") {
      if (active !== undefined || result.pending_until !== pendingUntil) throw new Error("申请不符");
      return result;
    }
    if ("binding" in result) return accept(result);
    if ("operation_id" in result) verifyExecutor(session, result);
    // 复用同一前台通道，在 guardWrites 确认原号之前复核响应在途期间的撤权。
    const latest = await runAction(session, { op: "status" });
    session.signal.throwIfAborted();
    if ("error_code" in latest)
      return latest.error_code === "cli.grant_invalid"
        ? latest
        : { error_code: "system.dependency_unavailable" };
    if (!("binding" in latest)) throw new Error("缺少原授权");
    checkScope(accept(latest), result);
    return result;
  }, assistant);
}
