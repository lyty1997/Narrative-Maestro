/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：普通入口和受管端均只认单份既有签名清单。分派与返回前由受管端按本机信任重新核验。
 */

import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import {
  signedLabRecord,
  verifyLabOperation,
  verifyLabReceipt,
  type LabEvidence,
  type LabPolicy
} from "./lab-admission.ts";
import { cleanupHash, writerReport } from "./lab-soak.ts";
import type { FixedService } from "./managed-service.ts";
import { checkWriterLimits } from "./managed-writer-capacity.ts";

export const entryEvidence = z.strictObject({
  native: signedLabRecord,
  cross: signedLabRecord,
  controller: signedLabRecord,
  command: signedLabRecord
}) satisfies z.ZodType<LabEvidence>;
const size = z.int().nonnegative();
const capacity = z.strictObject({
  sizes: z.strictObject({ registry: size, keys: size, archive: size, rows: size }),
  warnings: z.array(z.enum(["registry", "keys", "archive", "rows"])).max(4)
});
const reserved = z.strictObject({ fresh: z.boolean(), proof: signedLabRecord });
const collected = z.strictObject({ report: writerReport, receipt: signedLabRecord });
const reply = z.union([capacity, reserved, signedLabRecord, collected]);
type Reply = z.infer<typeof reply>;
export type EntryRoutes = Pick<
  Parameters<FixedService["serve"]>[0],
  "preflight" | "reserve" | "retire" | "collect"
>;

function one<T>(raw: Uint8Array, schema: z.ZodType<T>) {
  // 拒绝 BOM，保留签名内层字节。parseLabRecord 对全帧做体积、UTF-8、唯一成员和结构校验。
  guard(raw.length > 0 && raw[0] !== 0xef);
  return parseLabRecord(raw, schema);
}

export function entryInput(raw: Uint8Array) {
  one(raw, entryEvidence);
}

export function entryOutput(raw: Uint8Array) {
  const parsed = one(raw, reply);
  if ("warnings" in parsed) guard(isDeepStrictEqual(parsed, checkWriterLimits(parsed.sizes)));
  return parsed;
}

// 这里只提供单清单已有动作。stage/start 需控制端当次核对，finish 需双端回收证据。
// 这三类均不能由清单代为完成。check 只读预检也不能充当核对或领取回执。
export async function dispatchEntry(
  input: Uint8Array,
  routes: EntryRoutes,
  current: () => LabPolicy,
  signal: AbortSignal
) {
  signal.throwIfAborted();
  const raw = Buffer.from(input);
  entryInput(raw);
  const local = current();
  const op = verifyLabOperation(local, raw);
  signal.throwIfAborted();
  let result: Reply;
  switch (op.action) {
    case "check":
      result = capacity.parse(routes.preflight(raw));
      break;
    case "open":
    case "reserve":
    case "query":
    case "stop":
      result = reserved.parse(routes.reserve(raw));
      break;
    case "retire":
      result = signedLabRecord.parse(await routes.retire(raw));
      break;
    case "collect":
      result = collected.parse(await routes.collect(raw));
      break;
    case "stage":
    case "start":
      throw Error("ENTRY_INCOMPLETE");
  }
  // 已开始的服务操作由原持锁者收尾。连接消失后不能再投递或重入执行。
  signal.throwIfAborted();
  const policy = current();
  guard(isDeepStrictEqual(local, policy));
  const output = Buffer.from(JSON.stringify(result));
  const parsed = entryOutput(output);
  if ("receipt" in parsed) {
    const r = verifyLabReceipt(policy, "writer", parsed.receipt, op);
    guard(r.result === "done" && r.evidence === cleanupHash("writer", parsed.report));
  } else if ("proof" in parsed) {
    const r = verifyLabReceipt(policy, "writer", parsed.proof, op);
    guard(!parsed.fresh || (r.result === "accepted" && (op.action === "open" || op.action === "reserve")));
    guard((op.action === "stop") === (r.result === "stopped"));
  } else if ("signature" in parsed) {
    const r = verifyLabReceipt(policy, "writer", parsed, op);
    guard(r.result === "hold" || r.result === "done");
  }
  signal.throwIfAborted();
  return output;
}
