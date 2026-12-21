/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本机外部协作的前台入口，管理一次配对、标准输入输出和中断清理。
 */

import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { print } from "./maestro/display.ts";
import { sendLegacy } from "./maestro/transport.ts";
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
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.stdout.on("error", stop);
  try {
    await print(
      jsonl
        ? JSON.stringify({ pair_code: pairCode })
        : `本次配对码：${pairCode}\n仅在自己的作品网页确认。输入 status 查看授权。project list 列书目，project search 加书名查找，project show 加作品编号核对。\n在书内授权后用 context 读取原文，director history 查看获准的问答，director chat 提问，director reply 交回答案，submit 候选稿、submit 讨论建议或 submit 审阅意见交稿，receipt 加操作号核对，exit 退出。`
    );
    const connection = { port, secret, signal: controller.signal };
    return await terminal({
      signal: controller.signal,
      jsonl,
      execute: async (command) => {
        try {
          return await sendLegacy(connection, command);
        } catch (cause) {
          controller.signal.throwIfAborted();
          // 旧版回环前台允许在原进程按操作号查回，绝不自动重试。
          if ("operation_id" in command) return { error_code: "system.dependency_unavailable" };
          throw cause;
        }
      }
    });
  } catch {
    if (controller.signal.aborted) return 0;
    await print(
      jsonl ? '{"error_code":"system.dependency_unavailable"}' : "无法连接本机协作服务，请核对地址和开关。"
    );
    return 1;
  } finally {
    stop();
    secret.fill(0);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    process.stdout.off("error", stop);
  }
}

process.exitCode = await main().catch(() => 1);
