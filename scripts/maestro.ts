/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本机外部协作的前台入口，管理一次配对、标准输入输出和中断清理。
 */

import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { CliStatus, CliContext, CliOriginal } from "@narrative-maestro/shared";

import { lines } from "./maestro/input.ts";
import { context, status, type FailureResult } from "./maestro/transport.ts";

const Options = z
  .tuple([z.literal("--api"), z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u)])
  .rest(z.literal("--jsonl"))
  .refine((args) => args.length <= 3 && Number(args[1].split(":")[2]) <= 65535);
const Command = z.strictObject({ op: z.enum(["status", "context", "exit"]) });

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

const materials = { draft: "工作稿", chapter: "正式版", outline: "大纲", rule: "本章安排" };
function safe(text: string): string {
  // 终端只解释真实换行。防止正文中的控制序列改写屏幕或掩盖来源。
  return text
    .replace(/\r\n/gu, "\n")
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, (ch) =>
      ch === "\n" || ch === "\t" ? ch : "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")
    );
}
function describeViewpoint(value: string): string {
  switch (value) {
    case "first":
    case "first_person":
      return "第一人称";
    case "second":
    case "second_person":
      return "第二人称";
    case "third":
    case "third_person":
      return "第三人称";
    case "omniscient":
      return "全知视角";
    default:
      return safe(value);
  }
}
function showOriginal(item: CliOriginal): string {
  const extra: string[] = [];
  if (item.kind === "rule") {
    const labels = {
      author_note: "叙述要求",
      ending: "结尾",
      ending_hook: "原结尾",
      perspective: "视角",
      pov: "叙述视角",
      tone: "语气"
    };
    for (const key of ["author_note", "ending", "ending_hook", "perspective", "pov", "tone"] as const) {
      const value = item[key];
      if (value === undefined) continue;
      extra.push(
        labels[key] +
          " · " +
          (key === "perspective" || key === "pov" ? describeViewpoint(value) : safe(value))
      );
    }
  }
  return [
    `【${materials[item.kind]} · 第${item.revision}版】` + (item.kind === "outline" ? safe(item.title) : ""),
    item.text === "" ? "（内容为空）" : safe(item.text),
    ...extra
  ].join("\n");
}
type Result = FailureResult | CliStatus | CliContext;
function explain(result: Result): string {
  if ("question" in result)
    return ["作者的问题", safe(result.question), ...result.materials.map(showOriginal)].join("\n\n");
  if (!("error_code" in result)) {
    const titles = { draft: "候选稿", discussion: "讨论建议", review_note: "审阅意见" };
    const title = safe(result.title).replace(/\s/gu, " ");
    return [
      `已获准协作《${title}》，有效至 ${new Date(result.expires_at).toLocaleString("zh-CN")}。`,
      `已选材料：${result.materials.map((m) => materials[m.kind] + " 第" + String(m.revision) + "版").join("、") || "无"}。`,
      `允许交回：${result.allow.map((k) => titles[k]).join("、") || "仅供阅读"}。`
    ].join("\n");
  }
  if (result.error_code === "cli.grant_invalid")
    return "尚未配对或授权已失效。请在作品网页核对配对码和授权范围。";
  if (result.error_code === "cli.basis_changed") return "原章或选定材料已变更，请回到网页重新核对并授权。";
  if (result.error_code === "cli.resource_not_found") return "所选原件已找不到，请回到网页重新选择。";
  if (result.error_code === "gitea.unavailable") return "暂时读不到正式版，请稍后重试。";
  if (result.error_code === "request.body_too_large") return "内容过长，请缩短输入或在网页减少要分享的材料。";
  if (result.error_code === "request.validation_failed")
    return "请输入 status 查看授权，context 读取原文，或 exit 退出。";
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
        : `本次配对码：${pairCode}\n仅在自己的作品网页确认。输入 status 查看授权，context 读取原文，exit 退出。`
    );
    for await (const line of lines(process.stdin)) {
      if (controller.signal.aborted) break;
      const command = line === null ? null : parse(line, jsonl);
      if (command?.op === "exit") {
        await print(jsonl ? '{"ok":true}' : "已退出。");
        break;
      }
      const connection = { port, secret, signal: controller.signal };
      const result: Result =
        command === null
          ? { error_code: line === null ? "request.body_too_large" : "request.validation_failed" }
          : command.op === "context"
            ? await context(connection)
            : await status(connection);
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
