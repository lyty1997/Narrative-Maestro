/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：逐步落盘白名单事件，按本轮清单恢复清理，报告只描述已执行的范围。
 */
import { openSync, writeFileSync, fsyncSync, closeSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { guard, record, recover, Blocked, type Event, type Slot, type Inventory } from "./lab.ts";
import { runReadOnly, type Lab } from "./suite.ts";

export function parseLog(text: string) {
  const lines = text.split("\n");
  // 最后一次追加意外中断时只使用完整落盘行。每轮先落盘再申请。
  lines.pop();
  const rows = lines.map((line) => record.parse(JSON.parse(line)));
  const latest = rows.at(-1);
  guard(latest);
  const tail = rows.filter((r) => r.owner.run === latest.owner.run);
  guard(tail.every((r) => JSON.stringify(r.owner) === JSON.stringify(latest.owner)));
  guard(tail.some((r) => r.step === "reserve" && r.result === "started"));
  guard(!tail.some((r) => r.step === "cleanup" && r.result === "passed"));
  return latest.owner;
}
export function logPath(root: string, id: string) {
  guard(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(id));
  return join(root, id + ".jsonl");
}
export async function resumeCleanup(root: string, id: string, pinned: Inventory, slot: Slot) {
  const path = logPath(root, id);
  const owner = parseLog(readFileSync(path, "utf8"));
  await recover(pinned, owner, slot);
  writeFileSync(
    path,
    JSON.stringify(record.parse({ owner, step: "cleanup", result: "passed", at: new Date().toISOString() })) +
      "\n",
    { flag: "a", flush: true }
  );
}
export async function readOnlyReport(root: string, pinned: Inventory, platform: Lab) {
  const id = randomUUID();
  const fd = openSync(logPath(root, id), "wx", 0o600);
  const rows: Event[] = [];
  const write = (value: Event) => {
    const row = record.parse(value);
    writeFileSync(fd, JSON.stringify(row) + "\n");
    fsyncSync(fd);
    rows.push(row);
  };
  let result: "completed" | "failed" | "blocked" = "failed";
  try {
    await runReadOnly(pinned, platform, write);
    guard(rows.filter((r) => r.step === "cleanup" && r.result === "passed").length === 4);
    result = "completed";
  } catch (error) {
    if (error instanceof Blocked) result = "blocked";
  } finally {
    closeSync(fd);
  }
  const summary = [
    "范围 E01–E03 只读子集（不签收 M1a）",
    id,
    result,
    ...rows.map((r) => [r.at, r.owner.run, r.owner.build, r.owner.round, r.step, r.result].join(" "))
  ];
  writeFileSync(join(root, id + ".txt"), summary.join("\n") + "\n", { flag: "wx", mode: 0o600, flush: true });
  return { id, result };
}
