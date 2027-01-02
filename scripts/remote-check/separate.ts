/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从多个实际退出的客户端进程发起专用连接，逐次核对原委托、材料与收回结果。
 */

import { z } from "zod";
import { ReminderIndex } from "../native/reminder-index.ts";
import { ownerOf } from "../native/package.ts";
import { CliContextSchema } from "@narrative-maestro/shared";
import { testVaultAvailable } from "../native-check/keyring.ts";
import { independentClient } from "../native-check/single.ts";
import type { Seat } from "./client.ts";
import { check, original, question } from "./scenario.ts";

export async function separate(seat: Seat) {
  if (!testVaultAvailable()) return;
  const c = await independentClient(seat.row.path, seat.cwd);
  const index = process.platform === "win32" ? new ReminderIndex(seat.cwd) : undefined;
  const quiet = () => {
    if (index) check(!index.running() && !index.list().length, "分次调用不应创建提醒或启动驻留进程");
  };
  let id: string | undefined;
  try {
    const { session_id } = await c.login();
    id = session_id;
    check(
      z.object({ state: z.literal("pending") }).safeParse(await c.status(session_id)).success,
      "分次等待"
    );
    quiet();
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
    quiet();
    const read = { op: "context", session_id };
    const context = CliContextSchema.parse(await c.run("context", read));
    check(
      context.basis_id === active.basis_id &&
        context.question === question &&
        context.materials[0]?.text === original,
      "分次取材"
    );
    quiet();
    check(
      z.strictObject({ ended: z.literal(true) }).safeParse(await c.logout(session_id)).success,
      "分次退出"
    );
    await c.error("context", read, "cli.grant_invalid");
    quiet();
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
