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
  ERROR_HTTP_STATUS,
  type CliReceipt
} from "@narrative-maestro/shared";
import type { Action } from "../maestro/results.ts";
import type { FailureResult } from "../maestro/transport.ts";
import { expectedReceipt, checkReceipt } from "../maestro/receipts.ts";
import { canonicalJson } from "../../packages/core/src/services/json-semantics.ts";
import { digest } from "./package.ts";
import { checksum, type Delegation } from "./delegation.ts";
import type { Index } from "./cache.ts";

const base = { operation_id: z.uuidv7(), basis_id: UuidSchema };
const expected = z.discriminatedUnion("op", [
  z.strictObject({ ...base, op: z.literal("submit"), kind: CliKindSchema, executor: CliExecutorSchema }),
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
    executor: CliExecutorSchema
  })
]);
const note = z.strictObject({ owner: checksum, request: checksum, expected, received: checksum.optional() });
const key = (id: string) => "write/" + digest(id);
const busy: FailureResult = { error_code: "request.idempotency_in_progress" };
const missing: FailureResult = { error_code: "cli.resource_not_found" };

function original(local: Index, id: string, operation: string) {
  const saved = local.get(key(operation), note);
  return saved?.owner === digest(id) && saved.expected.operation_id === operation ? saved : undefined;
}

export function reserve(ref: Delegation, action: Action): Action | FailureResult {
  return ref.current((local, row) => {
    if (row.outstanding && !(action.op === "receipt" && action.operation_id === row.outstanding)) return busy;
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
    local.put(ref.id, { ...row, outstanding: operation_id });
    local.put(
      key(operation_id),
      note.parse({ owner: digest(ref.id), request, expected: expectedReceipt(action) })
    );
    return action;
  });
}

export function confirm(ref: Delegation, result: CliReceipt): void {
  ref.current((local, row) => {
    const prior = original(local, ref.id, result.operation_id);
    if (!prior) throw new Error("缺少原委托的提交记录");
    checkReceipt(prior.expected, result);
    const received = digest(canonicalJson(result));
    if (prior.received && prior.received !== received) throw new Error("原回执被更改");
    if (!prior.received) local.put(key(result.operation_id), { ...prior, received });
    if (row.outstanding === result.operation_id) local.put(ref.id, { ...row, outstanding: undefined });
  });
}

// 明确拒绝时才解除对下一笔写入的阻止。404 查无回执、服务异常或超时仍按未知处理。
export function refused(ref: Delegation, action: Action, error: FailureResult): void {
  if (action.op !== "submit" && action.op !== "director.chat" && action.op !== "director.reply") return;
  if (ERROR_HTTP_STATUS[error.error_code] >= 500 || error.error_code === "request.idempotency_in_progress")
    return;
  ref.current((local, row) => {
    if (row.outstanding === action.operation_id) {
      local.remove(key(action.operation_id));
      local.put(ref.id, { ...row, outstanding: undefined });
    }
  });
}
