/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本机外部协作的前台入口，管理一次配对、标准输入输出和中断清理。
 */

import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { foregroundPrinter } from "./maestro/display.ts";
import { sendLegacy } from "./maestro/transport.ts";
import { guardWrites } from "./maestro/receipts.ts";
import { terminal } from "./maestro/terminal.ts";

const Options = z
  .tuple([z.literal("--api"), z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u)])
  .rest(z.literal("--jsonl"))
  .refine((args) => args.length <= 3 && Number(args[1].split(":")[2]) <= 65535);

async function main(): Promise<number> {
  const args = Options.safeParse(process.argv.slice(2));
  if (!args.success) {
    process.stderr.write("用法：pnpm --silent maestro --api http://127.0.0.1:<端口> [--jsonl]\n");
    return 2;
  }
  const port = Number(args.data[1].split(":")[2]);
  const jsonl = args.data.length === 3;
  const controller = new AbortController();
  const secret = randomBytes(32);
  const pairCode = createHash("sha256").update(secret).digest("base64url");
  const stop = (): void => {
    controller.abort();
    process.stdin.destroy();
  };
  const output = foregroundPrinter(controller.signal, stop);
  const { print } = output;
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    await print(
      jsonl
        ? JSON.stringify({ pair_code: pairCode })
        : [
            `本次作品分享码：${pairCode}`,
            "打开要分享的作品，点「外部助手」。已有授权记录时点「新增授权」。仅在本人网页粘贴该码，再勾选「使用旧版本机前台」。",
            "查看授权  status    结束连接  exit",
            "核对本书  project list ｜ project search 书名 ｜ project show 作品编号",
            "阅读材料  context    查看问答  director history",
            "继续对话  director chat 问题 ｜ director reply 回答",
            "提交内容  submit 候选稿 ｜ submit 讨论建议 ｜ submit 审阅意见",
            "查看结果  receipt 交稿编号或对话编号"
          ].join("\n")
    );
    const connection = { port, secret, signal: controller.signal };
    const execute = guardWrites((command) => sendLegacy(connection, command), controller.signal);
    const result = await terminal({
      print,
      signal: controller.signal,
      jsonl,
      execute: async (command) => {
        try {
          return await execute(command);
        } catch (cause) {
          controller.signal.throwIfAborted();
          // 业务请求和交付复核都可能在提交后断线。保留这次前台的原号，只准显式查回。
          if ("operation_id" in command) return { error_code: "system.dependency_unavailable" };
          throw cause;
        }
      },
      outstanding: execute.outstanding
    });
    return output.failed ? 1 : result;
  } catch {
    if (output.failed) return 1;
    if (controller.signal.aborted) return 0;
    await print(
      jsonl
        ? '{"error_code":"system.dependency_unavailable"}'
        : "无法连接 Narrative Maestro，请检查服务是否已启动。"
    );
    return 1;
  } finally {
    stop();
    secret.fill(0);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

process.exitCode = await main().catch(() => 1);
