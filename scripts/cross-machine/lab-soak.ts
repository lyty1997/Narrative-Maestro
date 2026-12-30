/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对长期试行的跨批排程、实际运行及独立回收证据，不把计时模拟当作实机记录。
 */
import { z } from "zod";
import { guard, owner } from "./lab.ts";
import { digest } from "../native/package.ts";
import {
  proofHash,
  verifyLabOperation,
  verifyLabReceipt,
  type LabPolicy,
  type SignedLabRecord
} from "./lab-admission.ts";
import { reservationFor } from "./lab-reservation.ts";

const hour = 3600000;
export const acceptanceCount = 37;
export function campaignLimit(continueAfterAcceptance?: true) {
  return continueAfterAcceptance === true ? acceptanceCount + 8 : acceptanceCount;
}
export interface SoakStep {
  readonly index: number;
  readonly batch: number;
  readonly dueMs: number;
  readonly build: "windows" | "linux";
  readonly round: 1 | 2;
}

// 首批一轮，九个完整批次后封存验收。仅明确续跑的队列再加两个批次。
export function soakStep(index: number, continueAfterAcceptance?: true): SoakStep {
  guard(Number.isSafeInteger(index) && index >= 0 && index < campaignLimit(continueAfterAcceptance));
  const within = index === 0 ? 0 : (index - 1) % 4;
  return {
    index,
    batch: index === 0 ? 1 : 2 + Math.floor((index - 1) / 4),
    dueMs: index * 2 * hour,
    build: within < 2 ? "windows" : "linux",
    round: within % 2 === 0 ? 1 : 2
  };
}

const id = owner.shape.run;
const hash = z.hash("sha256");
export const sample = z.strictObject({
  campaign: id,
  generation: z.int().positive(),
  batch: id,
  run: id,
  source: z.hash("sha1"),
  candidate: hash,
  build: owner.shape.build,
  round: owner.shape.round,
  startMs: z.int().nonnegative(),
  cleanMs: z.int().nonnegative(),
  batchOpenedMs: z.int().nonnegative(),
  clock: id,
  // 来源须为已经核验、绑定该运行号的实际服务与双端回收记录。
  production: z.literal(true),
  workbench: z.literal(true),
  proof: hash,
  retired: z.literal(2),
  clean: z.literal(true),
  humanActions: z.literal(0),
  charged: z.literal(0),
  unresolved: z.literal(0),
  healthContinuous: z.literal(true)
});
export type SoakSample = z.infer<typeof sample>;

// 验收只收两端独立确认的阶段和设备摘要。不能由控制端从预扣或退出码推断回收。
const cleanup = z.strictObject({
  devices: z.tuple([hash, hash]).refine(([a, b]) => a !== b),
  stopped: z.literal(true),
  remaining: z.literal(0),
  unresolved: z.literal(0)
});
export const writerReport = cleanup.extend({
  production: z.literal(true),
  workbench: z.literal(true),
  charged: z.literal(0),
  active: z.literal(0),
  archiveVerified: z.literal(true)
});
const desktopReport = cleanup.extend({
  a: z.literal("revoked"),
  b: z.literal("restored"),
  uninstalled: z.literal(2)
});

export interface CleanupEvidence {
  readonly writer: { readonly report: unknown; readonly receipt: SignedLabRecord };
  readonly desktop: { readonly report: unknown; readonly receipt: SignedLabRecord };
}

export function cleanupHash(role: "writer" | "desktop", report: unknown) {
  return digest(JSON.stringify((role === "writer" ? writerReport : desktopReport).parse(report)));
}

export function verifiedCleanup(policy: LabPolicy, command: Uint8Array, evidence: CleanupEvidence) {
  const op = verifyLabOperation(policy, command);
  guard(op.action === "collect" && op.claim.scenario === "workbench");
  const writer = writerReport.parse(evidence.writer.report);
  const desktop = desktopReport.parse(evidence.desktop.report);
  guard(writer.devices.every((d, i) => d === desktop.devices[i]));
  for (const role of ["writer", "desktop"] as const) {
    const report = role === "writer" ? writer : desktop;
    const signed = verifyLabReceipt(policy, role, evidence[role].receipt, op);
    guard(signed.result === "done" && signed.evidence === cleanupHash(role, report));
  }
  return {
    run: op.claim.run,
    batch: op.claim.batch,
    campaign: op.claim.campaign,
    generation: op.claim.generation,
    build: op.claim.build,
    round: op.claim.round,
    source: op.commit,
    candidate: reservationFor(op).candidate,
    retired: writer.devices.length,
    charged: writer.charged,
    unresolved: writer.unresolved,
    clean: true,
    production: writer.production,
    workbench: writer.workbench,
    proof: digest(JSON.stringify([proofHash(evidence.writer.receipt), proofHash(evidence.desktop.receipt)]))
  } as const;
}

// 校验连续前缀供控制端续查。真正执行前还要通过实时准入，不能据此授权或补发操作。
export function soakProgress(
  raw: unknown,
  continueAfterAcceptance?: true
): { next: SoakStep | null; completed: number; elapsedMs: number } {
  const count = campaignLimit(continueAfterAcceptance);
  const rows = z.array(sample).max(count).parse(raw);
  const runs = new Set<string>(),
    proofs = new Set<string>(),
    sources = new Set<string>(),
    batches = new Set<string>();
  let last: SoakSample | undefined;
  const first = rows[0];
  const builds = new Map<string, string>();
  for (const [i, row] of rows.entries()) {
    const step = soakStep(i, continueAfterAcceptance);
    guard(
      first?.campaign === row.campaign && row.generation === first.generation && row.clock === first.clock
    );
    guard(!runs.has(row.run) && !proofs.has(row.proof));
    runs.add(row.run);
    proofs.add(row.proof);
    sources.add(row.source);
    guard(!builds.has(row.candidate) || builds.get(row.candidate) === row.source);
    builds.set(row.candidate, row.source);
    guard(row.build === step.build && row.round === step.round);
    guard(row.startMs >= first.startMs + step.dueMs && row.cleanMs > row.startMs);
    guard(row.batchOpenedMs <= row.startMs && row.cleanMs - row.batchOpenedMs < 8 * hour);
    if (last) {
      guard(row.startMs >= last.cleanMs && row.cleanMs - last.cleanMs <= 8 * hour);
      if (soakStep(i - 1, continueAfterAcceptance).batch === step.batch) {
        guard(
          row.batch === last.batch &&
            row.batchOpenedMs === last.batchOpenedMs &&
            row.source === last.source &&
            row.candidate === last.candidate
        );
      } else {
        guard(!batches.has(row.batch) && row.batchOpenedMs >= last.cleanMs);
      }
    }
    batches.add(row.batch);
    if (i + 1 === acceptanceCount)
      guard(
        row.cleanMs - first.startMs >= 72 * hour &&
          sources.size >= 3 &&
          builds.size >= 3 &&
          batches.size === 10
      );
    if (i >= acceptanceCount) {
      const accepted = rows[acceptanceCount - 1];
      guard(accepted?.source === row.source && accepted.candidate === row.candidate);
    }
    last = row;
  }
  const elapsedMs = first && last ? last.cleanMs - first.startMs : 0;
  return {
    next: rows.length === count ? null : soakStep(rows.length, continueAfterAcceptance),
    completed: rows.length,
    elapsedMs
  };
}
