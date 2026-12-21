/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在受信通道解析单个 v2 帧，按原操作派发至现有授权服务，客户端不可填入设备。
 */

import type { Context } from "hono";
import { z } from "zod";
import {
  cliSessionProof,
  type CliChannel,
  type CliService,
  type CliSessionProof
} from "@narrative-maestro/core";
import {
  CliCommandSchema,
  CliBeginPayloadSchema,
  CliGrantEndPayloadSchema,
  CliRenewStatusPayloadSchema,
  CliRenewChallengePayloadSchema,
  CliRenewConfirmPayloadSchema,
  CliPairCodeSchema,
  CliSessionStatusSchema,
  type CliCommand
} from "@narrative-maestro/shared";
import { AppError } from "../lib/app-error.ts";
import { parseJsonBody } from "../lib/parse.ts";
import { ok, okList, okPage, replayResponse } from "../lib/response.ts";
import { toPageMeta } from "../lib/route-helpers.ts";
import {
  cliHistory,
  cliProject,
  grantResource,
  contributionReceipt,
  turnReceipt
} from "../lib/wire/cli-mapper.ts";
import type { AppEnv } from "../types.ts";
import { JSON_BODY_LIMIT_BYTES } from "../middleware/json-body-limit.ts";

const frameSchema = z.strictObject({
  v: z.literal(2),
  op: z.string(),
  session_id: z.uuidv7().toLowerCase(),
  proof: CliPairCodeSchema,
  payload: z.unknown()
});

function invalid(): never {
  throw new AppError("request.validation_failed");
}

// JSON.parse 已校验语法，但同名成员只留下最后一次。协议恰好有外层和一个扁平
// payload。复用 Hono 缓存的原始字节，按字符串外的分隔符核对成员总数和载荷长度。
// 只看 ASCII 结构字节，不受多字节正文、转义的键名或字符串里的括号影响。
function payloadSize(raw: Uint8Array, fields: number) {
  let quoted = false,
    objects = 0,
    payloadStart = 0,
    bytes = 0,
    count = 0;
  for (let i = 0; i < raw.length; i++) {
    const b = raw[i];
    if (quoted && b === 0x5c) {
      i++;
      continue;
    }
    if (b === 0x22) {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (b === 0x0a || b === 0x0d || b === 0x5b) invalid();
    if (b === 0x3a) count++;
    if (b === 0x7b) {
      objects++;
      if (objects === 2) payloadStart = i;
    }
    if (b === 0x7d && !bytes) bytes = i + 1 - payloadStart;
  }
  if (objects !== 2 || count !== fields) invalid();
  return bytes;
}

async function status(service: CliService, source: CliSessionProof) {
  const access = await service.sessionStatus(source);
  if ("pendingUntil" in access) return { state: "pending", pending_until: access.pendingUntil.toISOString() };
  if (!access.binding) throw new AppError("cli.grant_invalid");
  return CliSessionStatusSchema.parse(
    "projectId" in access
      ? {
          ...grantResource(access),
          binding: access.binding,
          ...(access.directorChat && {
            conversation_revision: access.conversationRevision,
            pending_turn_id: access.pendingTurnId
          })
        }
      : { scope: "catalog", expires_at: access.expiresAt.toISOString(), binding: access.binding }
  );
}

type Action = Exclude<CliCommand, { op: "exit" }>;
async function dispatch(c: Context<AppEnv>, service: CliService, source: CliSessionProof, cmd: Action) {
  const request = c.get("requestContext");
  switch (cmd.op) {
    case "status":
      return ok(c, await status(service, source));
    case "context":
      return ok(c, await service.context(source));
    case "receipt": {
      const result = await service.receipt(source, cmd.operation_id);
      return ok(c, "operation" in result ? turnReceipt(result) : contributionReceipt(result));
    }
    case "project.show":
      return ok(c, cliProject(await service.catalog.show(source, cmd.project_id)));
    case "director.history":
    case "project.list":
    case "project.search": {
      const query = {
        limit: Math.min(cmd.limit ?? 20, cmd.op === "director.history" ? 100 : 50),
        ...(cmd.cursor !== undefined && { cursor: cmd.cursor })
      };
      if (cmd.op === "director.history") {
        const page = await service.history.read(source, query);
        return okPage(c, cliHistory(page), toPageMeta(page.nextCursor, query.limit, cmd.cursor));
      }
      const page = await service.catalog.search(source, {
        ...query,
        ...(cmd.op === "project.search" && { q: cmd.q })
      });
      return okList(c, page.items.map(cliProject), toPageMeta(page.nextCursor, query.limit, cmd.cursor));
    }
    case "director.chat":
    case "director.reply": {
      const common = { basisId: cmd.basis_id, expectedRevision: cmd.expected_revision, content: cmd.content };
      const result =
        cmd.op === "director.chat"
          ? await service.director.chat(
              source,
              cmd.operation_id,
              { ...common, clientMessageId: cmd.client_message_id },
              request
            )
          : await service.director.reply(
              source,
              cmd.operation_id,
              { ...common, turnId: cmd.turn_id, executor: cmd.executor },
              request
            );
      return result.replayed
        ? replayResponse(c, result.responseBody, result.responseStatus)
        : ok(c, turnReceipt(result.result), 201);
    }
    case "submit": {
      if (!cmd.executor) invalid();
      const result = await service.submit(
        source,
        cmd.operation_id,
        { basisId: cmd.basis_id, kind: cmd.kind, text: cmd.text, executor: cmd.executor },
        request
      );
      return result.replayed
        ? replayResponse(c, result.responseBody, result.responseStatus)
        : ok(c, contributionReceipt(result.result), 201);
    }
  }
}

export type CliChannelResolver = (frame: z.infer<typeof frameSchema>) => Promise<NonNullable<CliChannel>>;

// 回环入口永远传 null。受信转接层单独提供已核对的设备，不能从 URL、请求头或帧推断。
export async function handleCliFrame(
  c: Context<AppEnv>,
  service: CliService,
  channel: CliChannel | CliChannelResolver
) {
  const frame = await parseJsonBody(c, frameSchema, { strictUtf8: true });
  const { op, payload } = frame;
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || "op" in payload) invalid();
  const size = payloadSize(
    new Uint8Array(await c.req.arrayBuffer()),
    Object.keys(frame).length + Object.keys(payload).length
  );
  if (op !== "submit" && size > JSON_BODY_LIMIT_BYTES.compact)
    throw new AppError("request.body_too_large", { params: { max_bytes: JSON_BODY_LIMIT_BYTES.compact } });
  const identity = typeof channel === "function" ? await channel(frame) : channel;
  const source = cliSessionProof(identity, frame.session_id, frame.proof);
  if (op === "pair.begin") {
    const begin = CliBeginPayloadSchema.safeParse(payload);
    if (!begin.success) invalid();
    return ok(c, await service.pairing.begin(source, begin.data), 201);
  }
  if (op === "auth.logout") {
    const end = CliGrantEndPayloadSchema.safeParse(payload);
    if (!end.success) invalid();
    const result = await service.endSession(source, end.data.operation_id);
    return result.replayed
      ? replayResponse(c, result.responseBody, result.responseStatus)
      : ok(c, result.result);
  }
  if (op === "status" && identity && CliRenewStatusPayloadSchema.safeParse(payload).success)
    return ok(c, await service.renewal.status(source));
  if (op === "renew.challenge") {
    const ask = CliRenewChallengePayloadSchema.safeParse(payload);
    if (!ask.success) invalid();
    return ok(c, await service.renewal.challenge(source, ask.data));
  }
  if (op === "renew.confirm") {
    const confirmation = CliRenewConfirmPayloadSchema.safeParse(payload);
    if (!confirmation.success) invalid();
    const result = await service.renewal.confirm(source, confirmation.data);
    return result.replayed
      ? replayResponse(c, result.responseBody, result.responseStatus)
      : ok(c, result.result);
  }
  const input = CliCommandSchema.safeParse({ op, ...payload });
  if (!input.success || input.data.op === "exit") invalid();
  return dispatch(c, service, source, input.data);
}
