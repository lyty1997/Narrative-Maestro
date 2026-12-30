/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在测试执行端持久领取已预扣的换版和派发操作，确认回执不能再次触发执行。
 */
import { randomBytes } from "node:crypto";
import { uptime } from "node:os";
import { guard } from "./lab.ts";
import { openLabStore, createLabStore } from "./lab-storage.ts";
import { currentCheck, verifyDesktopReservation, type WriterCheck } from "./lab-reservation.ts";
import {
  labPolicy,
  checkedWindow,
  type ControllerCheck,
  verifyControllerCheck,
  verifyLabOperation,
  type LabPolicy,
  type SignedLabRecord
} from "./lab-admission.ts";

type Observation = Parameters<typeof verifyDesktopReservation>[3];

export function initializeDesktopClaims(base: string, local: LabPolicy) {
  const policy = labPolicy.parse(local);
  guard(policy.enabled);
  createLabStore(base, "desktop", (db) => {
    db.exec(
      "CREATE TABLE policy(id INTEGER PRIMARY KEY CHECK(id=1), campaign TEXT NOT NULL, generation INTEGER NOT NULL) STRICT"
    );
    db.exec(
      "CREATE TABLE claims(run TEXT PRIMARY KEY, request TEXT NOT NULL, checkpoint TEXT NOT NULL, stage TEXT NOT NULL, start TEXT, collect TEXT) STRICT"
    );
    db.prepare("INSERT INTO policy VALUES(1,?,?)").run(policy.campaign, policy.generation);
  });
}

// 读到的实测值须由本机固定任务和当前受信的写作机回执提供，不能从候选命令复制。
// 只登记执行意图。领取后若发生中断，按原号核实结果，不能把领取记录当成功。
export function claimDesktopAction(...args: Parameters<typeof takeDesktopAction>): boolean {
  return !!takeDesktopAction(...args);
}

// 保留本次握手的起点。固定执行器在完成磁盘操作后、真正启动前用同一个截止窗口复核。
export function takeDesktopAction(
  base: string,
  raw: Uint8Array,
  reserve: Uint8Array,
  receipt: SignedLabRecord,
  observe: () => { local: LabPolicy; observed: Observation },
  refresh: (nonce: string) => { writer: WriterCheck; controller: ControllerCheck }
) {
  // 校验静态信息后再请求两端复核。不在数据库事务内等待网络。
  const pre = observe();
  const first = verifyDesktopReservation(pre.local, reserve, receipt, pre.observed);
  const phase = verifyLabOperation(pre.local, raw);
  guard(phase.requestHash === first.requestHash && (phase.action === "stage" || phase.action === "start"));
  const start = uptime();
  const since = performance.now();
  const nonce = randomBytes(32).toString("hex");
  const checked = refresh(nonce);
  const store = openLabStore(base, "desktop");
  const validate = (answer = checked, challenge = nonce) => {
    const { local, observed } = observe();
    const op = verifyDesktopReservation(local, reserve, receipt, observed);
    const action = verifyLabOperation(local, raw);
    guard(action.commandHash === phase.commandHash && op.requestHash === first.requestHash);
    guard(action.requestHash === op.requestHash && (action.action === "stage" || action.action === "start"));
    const { status: writer, request } = currentCheck(local, action, challenge, answer.writer);
    const { proof, remainingMs } = answer.controller;
    verifyControllerCheck(local, proof, op.claim.run, checkedWindow(request, remainingMs));
    const left = Math.min(remainingMs, writer.remainingMs);
    const elapsed = uptime() - start;
    const duration = performance.now() - since;
    guard(
      writer.checkpoint === observed.checkpoint &&
        elapsed >= 0 &&
        elapsed < 30 &&
        duration >= 0 &&
        duration < 30000 &&
        duration < left &&
        (elapsed + 1) * 1000 < left
    );
    return { op, action, writer, local };
  };
  const claimed = store((db) => {
    const { op, action, writer, local } = validate();
    const current = db.prepare("SELECT campaign,generation FROM policy WHERE id=1").get();
    guard(current?.["campaign"] === local.campaign && current["generation"] === local.generation);
    guard(action.action === "stage" || action.action === "start");
    const prior = db
      .prepare("SELECT request,checkpoint,stage,start,collect FROM claims WHERE run=?")
      .get(op.claim.run);
    if (prior) {
      guard(prior["collect"] === null);
      guard(prior["request"] === op.requestHash && prior["checkpoint"] === writer.checkpoint);
      const saved = prior[action.action];
      if (saved !== null) {
        guard(saved === action.commandHash);
        return false;
      }
      guard(action.action === "start");
      guard(
        db
          .prepare("UPDATE claims SET start=? WHERE run=? AND start IS NULL")
          .run(action.commandHash, op.claim.run).changes === 1
      );
    } else {
      guard(action.action === "stage");
      guard(
        db
          .prepare("INSERT INTO claims VALUES(?,?,?,?,NULL,NULL)")
          .run(op.claim.run, op.requestHash, writer.checkpoint, action.commandHash).changes === 1
      );
    }
    return true;
  });
  // COMMIT 可能等待读锁。等待期间若本机停用或时间已耗尽，保留领取记录，禁止执行和重领。
  if (!claimed) return null;
  validate();
  return (verifyLocal: () => void) => {
    // 耗时的包核对和回读期间控制端可能已停调度，独立检查点不一定随之变化。
    // 领取后只重新问询，不重领。先后两份证明都必须仍在原来的时间窗口内。
    validate();
    const current = randomBytes(32).toString("hex");
    const reply = refresh(current);
    validate();
    validate(reply, current);
    // 对端等待期间本机原件可能被替换。复验原件也不能延长这次领取的期限。
    verifyLocal();
    validate();
    validate(reply, current);
  };
}
