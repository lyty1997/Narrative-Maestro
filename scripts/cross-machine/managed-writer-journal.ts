/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在专用写作机账本内原子选择普通候选，保留各阶段意图与脱敏回读结果。
 */
import { z } from "zod";
import { digest } from "../native/package.ts";
import { guard, owner } from "./lab.ts";
import { labPolicy, type LabPolicy } from "./lab-admission.ts";
import { initializeLabLedger } from "./lab-ledger.ts";
import { openLabStore } from "./lab-storage.ts";
import { writerTrust } from "./managed-writer-release.ts";

const sha = z.hash("sha256");
const selection = z
  .strictObject({
    run: owner.shape.run,
    request: sha,
    candidate: sha,
    stage: sha,
    baseline: sha,
    staged: z.boolean(),
    start: sha.nullable(),
    job: sha.nullable(),
    running: z.boolean(),
    retire: sha.nullable(),
    devices: z.tuple([sha, sha]).nullable(),
    archive: sha.nullable(),
    collect: sha.nullable(),
    cleared: z.boolean(),
    rollback: z.boolean()
  })
  .refine(
    (r) =>
      (!r.rollback || !r.start) &&
      (!r.start || r.staged) &&
      (!r.job || r.start) &&
      (!r.running || r.job) &&
      (!r.retire || r.running) &&
      (r.devices === null) === (r.archive === null) &&
      (!r.devices || r.retire) &&
      (!r.collect || r.devices) &&
      (!r.cleared || r.collect)
  );
export type WriterSelection = z.infer<typeof selection>;
const journal = z
  .strictObject({
    trust: sha,
    rows: z.array(selection).max(48)
  })
  .refine(
    (s) =>
      new Set(s.rows.map((r) => r.run)).size === s.rows.length && s.rows.slice(0, -1).every((r) => r.cleared)
  );

export function initializeManagedWriter(base: string, local: LabPolicy) {
  const policy = labPolicy.parse(local);
  guard(policy.enabled);
  // 仅本机首次核准时初始化。中途中断不在服务重启时补造记录。
  initializeLabLedger(base, policy.generation);
  openLabStore(
    base,
    "ledger"
  )((db) => {
    db.exec(
      "CREATE TABLE selections(id INTEGER PRIMARY KEY CHECK(id = 1), body TEXT NOT NULL, sha TEXT NOT NULL) STRICT"
    );
    const body = JSON.stringify(journal.parse({ trust: writerTrust(policy), rows: [] }));
    db.prepare("INSERT INTO selections VALUES(1,?,?)").run(body, digest(body));
  });
}

// 选择器只存内容摘要。服务用已封存的该摘要目录启动普通身份，业务进程没有写权限。
// 领取后的未知结果不可重新领取。每次只在事务内改本地记录，外部操作在提交后执行。
export function writerJournal(base: string, policy: LabPolicy) {
  const store = openLabStore(base, "ledger");
  const trust = writerTrust(policy);
  function access<T>(fn: (rows: WriterSelection[]) => T, beforeCommit?: () => void): T {
    return store((db) => {
      const record = db
        .prepare("SELECT body,sha FROM selections WHERE id=1 AND length(CAST(body AS BLOB))<=65536")
        .get();
      const raw = record?.["body"];
      guard(typeof raw === "string" && record?.["sha"] === digest(raw));
      const current = journal.parse(JSON.parse(raw));
      guard(current.trust === trust);
      const value = fn(current.rows);
      const next = JSON.stringify(journal.parse(current));
      if (next !== raw) {
        guard(
          db.prepare("UPDATE selections SET body=?,sha=? WHERE id=1").run(next, digest(next)).changes === 1
        );
        beforeCommit?.();
      }
      return value;
    });
  }
  return {
    inventory: () => access((rows) => ({ count: rows.length, last: rows.at(-1), previous: rows.at(-2) })),
    selected: () => access((rows) => rows.findLast((r) => !r.rollback)),
    get: (run: string) => access((rows) => rows.find((r) => r.run === run)),
    select: (sequence: number, row: WriterSelection, beforeCommit?: () => void) =>
      access((rows) => {
        const saved = rows[sequence - 1];
        if (saved) {
          guard(saved.request === row.request && saved.stage === row.stage);
          return false;
        }
        guard(rows.length + 1 === sequence);
        rows.push(row);
        return true;
      }, beforeCommit),
    update: <T>(
      sequence: number,
      request: string,
      change: (row: WriterSelection) => T,
      beforeCommit?: () => void
    ) =>
      access((rows) => {
        const row = rows.at(-1);
        guard(rows.length === sequence && row?.request === request && !row.rollback);
        return change(row);
      }, beforeCommit)
  };
}
