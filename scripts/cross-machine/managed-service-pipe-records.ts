/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：复用原批任务与归档校验，限定本机四步证据及可重复执行的只读核对。
 */
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import { digest } from "../native/package.ts";
import { start, type Job } from "./batch-policy.ts";
import { writerInstance } from "./dedicated.ts";
import { guard, owner } from "./lab.ts";
import type { parseHistory } from "./removal-history.ts";
import { referenceHash, verifyRetention } from "./removal-history.ts";

const sha = z.hash("sha256");
const stamp = z.strictObject({ count: z.int().min(2).max(8192), original: sha, reference: sha });
const session = { run: owner.shape.run, request: sha, start: sha };
export const launch = z.strictObject({
  run: owner.shape.run,
  build: owner.shape.build,
  round: owner.shape.round,
  scenario: z.enum(["pairing", "workbench"]),
  candidate: sha,
  pack: sha
});
export const owned = z.strictObject({
  run: owner.shape.run,
  inventory: z.literal("3/1/4"),
  engine: z.literal(true),
  marker: z.literal(true)
});
export const cleared = z.strictObject({
  run: owner.shape.run,
  inventory: z.literal("0/0/0"),
  engine: z.literal(false),
  marker: z.literal(false)
});
export const prepared = z.strictObject({ job: start, resources: owned });
export const audit = z.strictObject({
  run: owner.shape.run,
  production: z.literal(true),
  workbench: z.literal(true),
  charged: z.literal(0),
  unresolved: z.literal(0)
});
export const prepare = z.strictObject({
  ...session,
  phase: z.literal("prepare"),
  launch,
  previous: sha.nullable()
});
const binding = { ...session, job: sha, retire: sha };
export const inspect = z.strictObject({ ...binding, phase: z.literal("disabled"), collect: sha.optional() });
export const archive = z.strictObject({ ...binding, phase: z.literal("archive"), stamp });
export const release = z.strictObject({
  ...binding,
  phase: z.literal("release"),
  stamp,
  collect: sha,
  audit
});
export const command = z.discriminatedUnion("phase", [prepare, inspect, archive, release]);
export type Command = z.infer<typeof command>;
export const frame = z.strictObject({ n: z.int().positive(), command });
export const reply = frame.extend({ value: z.unknown() });

export type History = ReturnType<typeof parseHistory>;
export type Rows = History["rows"];
export type Launch = z.infer<typeof launch>;
export function verifyJob(input: Launch, value: unknown): Job {
  const { job, resources } = prepared.parse(value);
  guard(
    input.run === resources.run &&
      job.run === input.run &&
      job.pack.build === input.build &&
      job.pack.round === input.round &&
      job.pack.sha256 === input.pack
  );
  return job;
}
export function retainedRows(previous: History | undefined, rows: unknown): Rows {
  const current = verifyRetention(previous, rows, referenceHash(rows));
  guard(current.length === (previous?.rows.length ?? 0) + 2);
  return current;
}
export function seal(run: string, rows: Rows) {
  const original = digest(JSON.stringify({ machine: writerInstance, run, rows }));
  return { count: rows.length, original, reference: referenceHash(rows) };
}
export function verifySealed(current: History | undefined, run: string, rows: Rows) {
  const expected = seal(run, rows);
  guard(
    current?.run === run &&
      current.machine === writerInstance &&
      current.sha256 === expected.original &&
      isDeepStrictEqual(current.rows, rows)
  );
  return expected;
}
