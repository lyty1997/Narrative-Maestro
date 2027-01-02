/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：受限入口的新帧与原单清单分离。每次交互只解析当前方向和阶段允许的封闭对象。
 */

import { z } from "zod";
import { parseLabRecord } from "./dedicated.ts";
import { guard } from "./lab.ts";
import { signedLabRecord } from "./lab-admission.ts";
import { ledgerStatus } from "./lab-ledger.ts";
import { sample } from "./lab-soak.ts";
import { entryEvidence } from "./managed-service-entry-envelope.ts";

export const controlLimit = 64 * 1024;
export const workbenchLimit = 512 * 1024 * 1024;
export const header = Buffer.from("NM348/1 ", "ascii");
const raw = entryEvidence;
const nonce = z.hash("sha256");
const proof = signedLabRecord;
const cleanup = z.strictObject({ report: z.record(z.string(), z.unknown()), receipt: proof });
const evidence = z.strictObject({ writer: cleanup, desktop: cleanup });
export const wireRequest = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("supply"), raw, bytes: z.int().positive().max(workbenchLimit) }),
  z.strictObject({ op: z.literal("open"), raw }),
  z.strictObject({ op: z.literal("reserve"), raw }),
  z.strictObject({ op: z.literal("stop"), raw, nonce }),
  z.strictObject({ op: z.literal("check"), raw, nonce }),
  z.strictObject({ op: z.literal("stage"), raw }),
  z.strictObject({ op: z.literal("start"), raw, stage: raw, desktop: proof }),
  z.strictObject({ op: z.literal("finish"), raw, evidence })
]);
export type WireRequest = z.infer<typeof wireRequest>;
export function wireInteractive(op: WireRequest["op"]): boolean {
  return op === "supply" || op === "open" || op === "reserve" || op === "stage" || op === "start";
}
export const writerAnswer = z.strictObject({ status: ledgerStatus, proof });
const query = z.strictObject({ nonce, writer: writerAnswer });
export const writePhase = z.enum(["receive", "publish", "open", "reserve"]);
export type WritePhase = z.infer<typeof writePhase>;
export const writeQuestion = query.extend({ phase: writePhase });
export const readyForBody = z.strictObject({ ready: z.literal(true) });
export const stoppedAnswer = writerAnswer.extend({
  ownership: z.enum(["unopened", "opened", "reused", "charged"])
});
export const controllerAnswer = z.strictObject({ remainingMs: z.int().positive(), proof });
const claim = z.strictObject({ fresh: z.boolean(), proof });
const interactive = z.union([query, claim]);
const replies = {
  supply: z.union([
    writeQuestion.extend({ phase: z.enum(["receive", "publish"]) }),
    readyForBody,
    z.strictObject({ candidate: z.hash("sha256"), fresh: z.boolean() })
  ]),
  open: z.union([writeQuestion.extend({ phase: z.literal("open") }), claim]),
  reserve: z.union([writeQuestion.extend({ phase: z.literal("reserve") }), claim]),
  stop: stoppedAnswer,
  check: writerAnswer,
  stage: interactive,
  start: interactive,
  finish: sample.omit({
    startMs: true,
    cleanMs: true,
    batchOpenedMs: true,
    clock: true,
    humanActions: true,
    healthContinuous: true
  })
};

export function encodeWire(value: unknown) {
  const body = Buffer.from(JSON.stringify(value));
  guard(body.length > 0 && body.length + header.length + 1 <= controlLimit);
  return Buffer.concat([header, body, Buffer.from("\n")]);
}

export function decodeWire<T>(line: Buffer, schema: z.ZodType<T>): T {
  guard(line.length <= controlLimit && line.subarray(0, header.length).equals(header) && line.at(-1) === 10);
  const body = line.subarray(header.length, -1);
  const value = parseLabRecord(body, z.unknown());
  // 只发、只收紧凑的单行 JSON。排除多文档、非整数长度伪装及 BOM 等表示差异。
  guard(body.equals(Buffer.from(JSON.stringify(value))));
  return schema.parse(value);
}

export function wireReply(op: WireRequest["op"], line: Buffer) {
  const schema: z.ZodType<z.infer<(typeof replies)[keyof typeof replies]>> = replies[op];
  return decodeWire(line, schema);
}

type Reply = ReturnType<typeof wireReply>;
export function isWireQuestion(response: Reply): response is Extract<Reply, { nonce: string }> {
  return "nonce" in response;
}
