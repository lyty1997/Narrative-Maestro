/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：由 168 固定管理端在领取后发布两份只读任务材料，核对原件、任务和终态后清理。
 */
import { readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkedBytes, directory, inspect, sameFile } from "../native/files.ts";
import { guard } from "./lab.ts";
import { signedLabRecord, type SignedLabRecord } from "./lab-admission.ts";
import { writerReport } from "./lab-soak.ts";
import { startDesktop, type DesktopManager, type DesktopStart } from "./managed-desktop.ts";
import { collectDesktop, type DesktopCleanup } from "./managed-desktop-collection.ts";
import { desktopTask } from "./managed-task.ts";

const users = ["nm-lab-a", "nm-lab-b"] as const;
type User = (typeof users)[number];
// 操作由固定宿主实现。任务名、命令、参数及凭据均不从传送材料读取。
// run 须在打开本机管道后、请求系统启动前再次调用 check，再按本次任务实例确认退出。
export interface ManagedTasks {
  idle(user: User): unknown;
  run(user: User, check: () => void, signal: AbortSignal): Promise<void>;
}
type StartInput = Parameters<typeof startDesktop>[1] & { start: Uint8Array; staged: SignedLabRecord };
type CollectInput = Parameters<typeof collectDesktop>[1];
const json = (value: unknown) => Buffer.from(JSON.stringify(value));

async function publish(
  host: DesktopManager,
  tasks: ManagedTasks,
  job: DesktopStart,
  command: { action: "start"; input: StartInput } | { action: "collect"; input: CollectInput },
  recheck: () => void
) {
  const { action, input: instruction } = command;
  const root = directory(join(host.base, "managed", "dispatch"));
  const files: [string, Buffer][] = [["stage.json", Buffer.from(instruction.stage)]];
  if (action === "collect") {
    files.push(
      ["report.json", json(writerReport.parse(instruction.writer.report))],
      ["collected.json", json(signedLabRecord.parse(instruction.writer.receipt))],
      ["command.json", Buffer.from(instruction.collect)]
    );
  } else {
    files.push(
      ["staged.json", json(signedLabRecord.parse(instruction.staged))],
      ["command.json", Buffer.from(instruction.start)]
    );
  }

  // 目录由安装阶段设置对应账号的只读 ACL。发现上次残留时连甲的文件也不写。
  const recipients = users.map((user) => {
    const dir = directory(join(root, user));
    guard(tasks.idle(user) === true && readdirSync(dir).length === 0);
    return { user, dir };
  });
  const entries: { path: string; verify: () => void }[] = [];
  for (const [name, bytes] of files)
    for (const { dir } of recipients) {
      const path = join(directory(dir), name);
      writeFileSync(path, bytes, { flag: "wx", flush: true });
      const prior = inspect(path);
      guard(prior && sameFile(prior, prior));
      entries.push({
        path,
        verify() {
          guard(
            directory(dir) === dir &&
              sameFile(prior, inspect(path)) &&
              checkedBytes(path, bytes.length).equals(bytes)
          );
        }
      });
    }
  const unchanged = () => {
    for (const { dir } of recipients) guard(readdirSync(directory(dir)).length === files.length);
    for (const entry of entries) entry.verify();
  };
  const read = (user: User) => {
    const { local } = host.observe();
    const sid = user === "nm-lab-a" ? local.windowsA : local.windowsB;
    const actual = desktopTask(host.base, user, sid, local.desktopRunner);
    guard(
      actual.action === action &&
        actual.run === job.run &&
        actual.build === job.build &&
        actual.round === job.round
    );
  };
  // 两端材料都通过真实的消费函数，再按各自的启动点复核。甲已运行时不可重读其初始空状态。
  unchanged();
  for (const user of users) read(user);
  const exits: Promise<void>[] = [];
  const group = new AbortController();
  try {
    for (const user of users) {
      unchanged();
      read(user);
      guard(tasks.idle(user) === true);
      recheck();
      let checks = 0;
      let permitted = false;
      const exit = tasks.run(
        user,
        () => {
          group.signal.throwIfAborted();
          checks += 1;
          guard(checks === 1);
          unchanged();
          read(user);
          recheck();
          permitted = true;
        },
        group.signal
      );
      guard(exit instanceof Promise);
      exits.push(
        exit.then((status) => {
          guard(permitted && checks === 1 && status === undefined);
        })
      );
    }
    await Promise.all(exits);
  } catch (error) {
    // 一端未确认就通知本轮的另一个监控者停止，等到它退出再交还控制权。
    group.abort();
    await Promise.allSettled(exits);
    throw error;
  }
  for (const user of users) guard(tasks.idle(user) === true);
  unchanged();
  // 两份 command 都先撤下。失败时保留现场，重查只能使用原有的领取记录。
  for (const entry of entries.reverse()) {
    entry.verify();
    unlinkSync(entry.path);
  }
  for (const { dir } of recipients) guard(readdirSync(directory(dir)).length === 0);
}

export async function startManagedTasks(host: DesktopManager, input: StartInput, tasks: ManagedTasks) {
  // 混合动作在写领取凭证前拒绝。派发类型由入口确定，不能让额外字段改变动作。
  guard(!("collect" in input));
  let exits: Promise<void> | undefined;
  const fresh = startDesktop(host, input, input.start, input.staged, (job, recheck) => {
    exits = publish(host, tasks, job, { action: "start", input }, recheck);
  });
  if (!fresh) return false;
  guard(exits);
  await exits;
  return true;
}

export function collectManagedTasks(
  host: DesktopManager,
  input: CollectInput,
  tasks: ManagedTasks,
  observation: Pick<DesktopCleanup, "stopped" | "result">
) {
  return collectDesktop(host, input, {
    stopped: (job) => observation.stopped(job),
    result: (job) => observation.result(job),
    uninstall: (job, recheck) => publish(host, tasks, job, { action: "collect", input }, recheck)
  });
}
