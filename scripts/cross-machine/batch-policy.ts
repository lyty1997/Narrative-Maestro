/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：对独立来宾的本机批次限定时间、轮次、两端包与本轮归属证据。
 */
import { z } from "zod";
import { actors } from "./fixture.ts";
import { guard, owner } from "./lab.ts";
import { clientAddress, dedicatedSlot } from "./dedicated.ts";
import { trial } from "./live-link.ts";

export const batchSocket = "/run/nm348-batch/control.sock";
const sha = z.hash("sha256");
export const pins = z.strictObject({
  slot: dedicatedSlot,
  client: z.literal(clientAddress),
  gate: sha,
  worker: sha,
  node: sha
});
export const pack = z.strictObject({ build: owner.shape.build, round: owner.shape.round, sha256: sha });
const who = z.strictObject({ account: z.uuid(), tenant: z.uuid() });
export const start = z
  .strictObject({ run: trial, pack, a: who, b: who })
  .refine((v) => v.a.account !== v.b.account && v.a.tenant !== v.b.tenant);
export const paired = z.strictObject({ id: z.uuidv7(), request: sha, pack });
export type Proof = z.infer<typeof paired>;
export const completion = z.strictObject({
  run: trial,
  stopped: z.literal(true),
  bindings: z.array(z.strictObject({ actor: z.enum(actors), ...who.shape, proof: paired })).max(2)
});
export type Job = z.infer<typeof start>;
// 即使当前登记为空，连接未建立或任一桌面未确认停止也不能声称本轮已经安全回收。
export function requireStopped(desktops: Record<"a" | "b", { readonly stopped: boolean }> | undefined) {
  guard(desktops?.a.stopped === true && desktops.b.stopped);
}
export class Limits {
  private readonly runs = new Set<string>();
  private readonly since: number;
  constructor(now: number) {
    this.since = now;
  }
  remaining(now: number) {
    guard(now >= this.since);
    return 8 * 3600000 - (now - this.since);
  }
  full() {
    return this.runs.size >= 8;
  }
  take(run: string, now: number) {
    guard(!this.full() && this.remaining(now) > 0 && !this.runs.has(trial.parse(run)));
    this.runs.add(run);
  }
}
export function verifyCompleted(
  job: Job,
  received: unknown,
  local: readonly { id: string; request: string }[]
) {
  const result = completion.parse(received);
  guard(result.run === job.run && result.bindings.length === local.length);
  const seen = new Set<string>();
  for (const [i, b] of result.bindings.entries()) {
    const p = b.proof;
    guard(
      actors[i] === b.actor &&
        !seen.has(p.id) &&
        b.account === job[b.actor].account &&
        b.tenant === job[b.actor].tenant
    );
    guard(
      p.pack.sha256 === job.pack.sha256 && p.pack.build === job.pack.build && p.pack.round === job.pack.round
    );
    guard(local.some((d) => d.id === p.id && d.request === p.request));
    seen.add(p.id);
  }
}
