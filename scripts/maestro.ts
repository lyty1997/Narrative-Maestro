/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本机外部协作的前台入口，管理一次配对、标准输入输出和中断清理。
 */

import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { CliStatus } from "@narrative-maestro/shared";

import { lines } from "./maestro/input.ts";
import { status, type FailureResult } from "./maestro/transport.ts";

const Options = z
  .tuple([z.literal("--api"), z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u)])
  .rest(z.literal("--jsonl"))
  .refine((args) => args.length <= 3 && Number(args[1].split(":")[2]) <= 65535);
const Command = z.strictObject({ op: z.enum(["status", "exit"]) });

function parse(text: string, jsonl: boolean): z.infer<typeof Command> | null {
  try {
    return Command.safeParse(jsonl ? JSON.parse(text) : { op: text.trim() }).data ?? null;
  } catch {
    return null;
  }
}

function print(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(text + "\n", (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function explain(result: FailureResult | CliStatus): string {
  if (!("error_code" in result)) {
    const titles = { draft: "候选稿", discussion: "讨论建议", review_note: "审阅意见" };
    const materials = { draft: "工作稿", chapter: "正式版", outline: "大纲", rule: "本章安排" };
    const title = result.title.replace(/\p{Cc}/gu, " ");
    return [
      `已获准协作《${title}》，有效至 ${new Date(result.expires_at).toLocaleString("zh-CN")}。`,
      `已选材料：${result.materials.map((m) => materials[m.kind] + " 第" + String(m.revision) + "版").join("、") || "无"}。`,
      `允许交回：${result.allow.map((k) => titles[k]).join("、") || "仅供阅读"}。`
    ].join("\n");
  }
  if (result.error_code === "cli.grant_invalid")
    return "尚未配对或授权已失效。请在作品网页核对配对码和授权范围。";
  if (result.error_code === "request.body_too_large") return "这一行太长，请缩短后重新输入。";
  if (result.error_code === "request.validation_failed") return "请输入 status 查看授权，或输入 exit 退出。";
  return "无法核实本机授权，请检查服务是否已开启。";
}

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
        : `本次配对码：${pairCode}\n仅在自己的作品网页确认。输入 status 查看授权，输入 exit 退出。`
    );
    for await (const line of lines(process.stdin)) {
      if (controller.signal.aborted) break;
      const command = line === null ? null : parse(line, jsonl);
      if (command?.op === "exit") {
        await print(jsonl ? '{"ok":true}' : "已退出。");
        break;
      }
      const result: FailureResult | CliStatus =
        command === null
          ? { error_code: line === null ? "request.body_too_large" : "request.validation_failed" }
          : await status({ port, secret, signal: controller.signal });
      await print(jsonl ? JSON.stringify(result) : explain(result));
    }
    return 0;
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
