/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：发出写入前保留原委托和操作摘要，结果未知时只能查回，不能换号、换授权或重投。
 */

import { z } from "zod";
import {
  CliKindSchema,
  CliExecutorSchema,
  UuidSchema,
  type CliReceipt,
  type CliSessionStatus
} from "@narrative-maestro/shared";
import type { Action } from "../maestro/results.ts";
import type { FailureResult } from "../maestro/transport.ts";
import { expectedReceipt, checkReceipt, uncertainWrite } from "../maestro/receipts.ts";
import { canonicalJson } from "../../packages/core/src/services/json-semantics.ts";
import { digest } from "./package.ts";
import { checksum, type Delegation, type Saved } from "./delegation.ts";
import type { Index } from "./cache.ts";

const base = { operation_id: z.uuidv7(), basis_id: UuidSchema };
const expected = z.discriminatedUnion("op", [
  z.strictObject({
    ...base,
    op: z.literal("submit"),
    kind: CliKindSchema,
    executor: CliExecutorSchema.optional()
  }),
  z.strictObject({
    ...base,
    op: z.literal("director.chat"),
    revision: z.int(),
    message: UuidSchema,
    contentHash: checksum
  }),
  z.strictObject({
    ...base,
    op: z.literal("director.reply"),
    revision: z.int(),
    turn: UuidSchema,
    executor: CliExecutorSchema.optional()
  })
]);
const note = z.strictObject({ owner: checksum, request: checksum, expected, received: checksum.optional() });
const key = (id: string) => "write/" + digest(id);
const busy: FailureResult = { error_code: "request.idempotency_in_progress" };
const missing: FailureResult = { error_code: "cli.resource_not_found" };
const pendingKey = (owner: string, op: string) => "pending/" + owner + "/" + op;
const intentKey = (owner: string, target: string) => "intent/" + owner + "/" + target;

// 不保存稿件。不同稿件彼此独立，同一轮回答即使改了正文也要先查原号。
// 旧版没有单独的稿件摘要，升级时保守锁定同依据同类贡献，直到核实旧回执。
function target(e: z.infer<typeof expected>, text?: string) {
  if (e.op === "submit") return digest(canonicalJson([e.op, e.basis_id, e.kind, text]));
  return digest(canonicalJson([e.op, e.basis_id, e.op === "director.reply" ? e.turn : e.revision]));
}

function track(local: Index, owner: string, operation: string, intent: string) {
  const slot = intentKey(owner, intent);
  if (local.get(slot, z.uuidv7())) throw new Error("存在未核实的同一操作");
  local.put(slot, operation);
  local.put(pendingKey(owner, operation), intent);
}

function migrate(local: Index, id: string, row: Saved) {
  if (!row.outstanding) return;
  const prior = original(local, id, row.outstanding);
  if (!prior || prior.received) throw new Error("请从原网页核对旧操作");
  track(local, prior.owner, row.outstanding, target(prior.expected));
  local.put(id, { ...row, outstanding: undefined });
}

function settle(local: Index, owner: string, operation: string) {
  const pending = pendingKey(owner, operation);
  const intent = local.get(pending, checksum);
  if (!intent || local.get(intentKey(owner, intent), z.uuidv7()) !== operation)
    throw new Error("待查操作不一致");
  local.remove(intentKey(owner, intent));
  local.remove(pending);
}

export function pendingPage(ref: Delegation, after?: string, status?: CliSessionStatus) {
  const page = (local: Index, row: Saved) => {
    migrate(local, ref.id, row);
    const ids = local.pending(digest(ref.id), after ? z.uuidv7().parse(after) : "");
    for (const id of ids) {
      const prior = original(local, ref.id, id);
      if (!prior || prior.received) throw new Error("待查回执不一致");
    }
    return { pending_operations: ids.slice(0, 50), next_cursor: ids.length > 50 ? ids[49] : null };
  };
  return status ? ref.withStatus(status, page) : ref.current(page);
}

function original(local: Index, id: string, operation: string) {
  const saved = local.get(key(operation), note);
  return saved?.owner === digest(id) && saved.expected.operation_id === operation ? saved : undefined;
}

export function reserve(ref: Delegation, action: Action): Action | FailureResult {
  return ref.selected((local, row) => {
    migrate(local, ref.id, row);
    if (action.op === "receipt") return original(local, ref.id, action.operation_id) ? action : missing;
    if (action.op !== "submit" && action.op !== "director.chat" && action.op !== "director.reply")
      return action;
    const { operation_id } = action;
    const request = digest(canonicalJson(action));
    const prior = local.get(key(operation_id), note);
    if (prior) {
      if (prior.owner !== digest(ref.id)) return missing;
      if (prior.request !== request) return { error_code: "request.idempotency_conflict" } as const;
      return { op: "receipt", operation_id } as const;
    }
    const owner = digest(ref.id);
    const e = expectedReceipt(action);
    const intent = target(e, action.op === "submit" ? action.text : undefined);
    if (
      local.get(intentKey(owner, intent), z.uuidv7()) ||
      (action.op === "submit" && local.get(intentKey(owner, target(e)), z.uuidv7()))
    )
      return busy;
    track(local, owner, operation_id, intent);
    local.put(key(operation_id), note.parse({ owner, request, expected: e }));
    return action;
  });
}

export function confirm(ref: Delegation, result: CliReceipt): void {
  ref.selected((local, row) => {
    const prior = original(local, ref.id, result.operation_id);
    if (!prior) throw new Error("缺少原委托的提交记录");
    checkReceipt(prior.expected, result);
    const received = digest(canonicalJson(result));
    if (prior.received && prior.received !== received) throw new Error("原回执被更改");
    if (!prior.received) {
      migrate(local, ref.id, row);
      settle(local, prior.owner, result.operation_id);
      local.put(key(result.operation_id), { ...prior, received });
    }
  });
}

// 明确拒绝时才解除对下一笔写入的阻止。404 查无回执、服务异常或超时仍按未知处理。
export function refused(ref: Delegation, action: Action, error: FailureResult): void {
  if (action.op !== "submit" && action.op !== "director.chat" && action.op !== "director.reply") return;
  if (uncertainWrite(error.error_code)) return;
  ref.current((local, row) => {
    const prior = original(local, ref.id, action.operation_id);
    if (prior && !prior.received && prior.request === digest(canonicalJson(action))) {
      migrate(local, ref.id, row);
      settle(local, prior.owner, action.operation_id);
      local.remove(key(action.operation_id));
    }
  });
}
