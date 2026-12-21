/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从多个实际退出的客户端进程发起专用连接，逐次核对原委托、材料与收回结果。
 */

import { z } from "zod";
import { setTimeout as delay } from "node:timers/promises";
import { ReminderIndex } from "../native/reminder-index.ts";
import { ownerOf } from "../native/package.ts";
import { CliContextSchema } from "@narrative-maestro/shared";
import { testVaultAvailable } from "../native-check/keyring.ts";
import { independentClient } from "../native-check/single.ts";
import type { Seat } from "./client.ts";
import { check, original, question } from "./scenario.ts";

// 只核对这个临时用户刚启动的提醒进程，信号 0 不改变其状态。
function exited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    if (e instanceof Error && "code" in e && e.code === "ESRCH") return true;
    throw e;
  }
}

export async function separate(seat: Seat, checked: () => Promise<void>) {
  if (!testVaultAvailable()) return;
  const c = await independentClient(seat.row.path, seat.cwd);
  const index = process.platform === "win32" ? new ReminderIndex(seat.cwd) : undefined;
  let id: string | undefined;
  try {
    const { session_id } = await c.login();
    id = session_id;
    check(
      z.object({ state: z.literal("pending") }).safeParse(await c.status(session_id)).success,
      "分次等待"
    );
    check(!index?.running(), "待配对不启动提醒");
    await c.restart();
    const active = z
      .object({
        basis_id: z.uuid(),
        binding: z.object({
          mode: z.literal("independent"),
          assistant: z.literal("antigravity"),
          session_id: z.literal(session_id)
        })
      })
      .parse(await c.status(session_id));
    const worker = index?.running();
    if (index) {
      check(worker && !exited(worker) && index.list().length === 1, "原分次进程结束后提醒未保留");
      await checked();
    }
    const read = { op: "context", session_id };
    const context = CliContextSchema.parse(await c.run("context", read));
    check(
      context.basis_id === active.basis_id &&
        context.question === question &&
        context.materials[0]?.text === original,
      "分次取材"
    );
    if (index) check(index.running() === worker && index.list().length === 1, "重复调用没有复用原提醒");
    check(
      z.strictObject({ ended: z.literal(true) }).safeParse(await c.logout(session_id)).success,
      "分次退出"
    );
    await c.error("context", read, "cli.grant_invalid");
    if (index) {
      if (!worker) throw new Error("未找到原提醒进程");
      for (let n = 0; n < 100 && !exited(worker); n++) await delay(100);
      check(exited(worker) && !index.running() && !index.list().length, "退出后仍有提醒");
      console.log("同用户 Windows 提醒跨命令复用，专用通道只核对到期点，退出后任务清空且原进程已退出");
    }
    check(c.count() === 6, "多进程");
    console.log("分次命令经独立 SSH 连接，六个原生进程核对原委托取稿、退出和清理");
  } finally {
    try {
      if (id && index) index.remove(id, ownerOf(seat.row));
    } finally {
      await c.close();
    }
  }
}
