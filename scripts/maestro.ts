/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本机外部协作的前台入口，管理一次配对、标准输入输出和中断清理。
 */

import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  cliExecutorLabel,
  type CliAccess,
  type CliProject,
  type CliContext,
  type CliOriginal,
  type CliReceipt
} from "@narrative-maestro/shared";

import { lines } from "./maestro/input.ts";
import {
  context,
  status,
  submit,
  sendTurn,
  receipt,
  projects,
  project,
  history,
  type HistoryPage,
  type ProjectPage,
  type FailureResult
} from "./maestro/transport.ts";
import { commands, type Command, type Foreground } from "./maestro/commands.ts";

const Options = z
  .tuple([z.literal("--api"), z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u)])
  .rest(z.literal("--jsonl"))
  .refine((args) => args.length <= 3 && Number(args[1].split(":")[2]) <= 65535);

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
type Result = HistoryPage | FailureResult | CliAccess | CliContext | CliReceipt | CliProject | ProjectPage;
function bookLine(item: CliProject): string {
  return `《${safe(item.title).replace(/\s/gu, " ")}》 · ${new Date(item.updated_at).toLocaleString("zh-CN")} 更新 · 作品编号 ${item.project_id}`;
}
const titles = { draft: "候选稿", discussion: "讨论建议", review_note: "审阅意见" };
function explain(result: Result, action?: Command["op"]): string {
  if ("messages" in result) {
    const output = result.messages.map((m) => {
      const label =
        m.role === "user"
          ? "你"
          : m.source === "external_cli"
            ? cliExecutorLabel(m.executor)
            : "站内 Director";
      return `${label}\n${safe(m.content)}`;
    });
    if (!output.length) output.push("这次尚未共享已完成的问答。");
    if (result.pending_turn) output.push("等外部助手回答\n" + safe(result.pending_turn.content));
    if (result.next_cursor) output.push("用 director history earlier 查看较早的问答。");
    return output.join("\n\n");
  }
  if ("operation" in result) {
    if (result.operation === "cli.director.chat")
      return `已登记提问「${safe(result.content)}」。${action === "receipt" ? "请输入 status 核对当前进度。" : "等外部助手回答。"}操作号 ${result.operation_id}。`;
    return `${cliExecutorLabel(result.executor)} 的回答已保存到 Director 对话。操作号 ${result.operation_id}。`;
  }
  if ("items" in result)
    return result.items.length ? result.items.map(bookLine).join("\n") : "获准的书目中没有找到匹配的作品。";
  if ("scope" in result && result.scope === "catalog")
    return `已获准查找书名，有效至 ${new Date(result.expires_at).toLocaleString("zh-CN")}。请使用 project list 或 project search 加书名。读稿需要重新配对。`;
  if ("project_id" in result && !("scope" in result) && !("contribution_id" in result))
    return bookLine(result);
  if ("contribution_id" in result) {
    const author = cliExecutorLabel(result.executor);
    if (action === "receipt") {
      const time = new Date(result.created_at).toLocaleString("zh-CN");
      return `已核对，${time} 已收到${author}的${titles[result.kind]}。本次查询不会改稿。操作号 ${result.operation_id}。`;
    }
    return `已收到${author}的${titles[result.kind]}。原稿未改动。操作号 ${result.operation_id}。`;
  }
  if ("question" in result)
    return ["作者的问题", safe(result.question), ...result.materials.map(showOriginal)].join("\n\n");
  if (!("error_code" in result)) {
    const title = safe(result.title).replace(/\s/gu, " ");
    return [
      `已获准协作《${title}》，有效至 ${new Date(result.expires_at).toLocaleString("zh-CN")}。`,
      `已选材料：${result.materials.map((m) => materials[m.kind] + " 第" + String(m.revision) + "版").join("、") || "无"}。`,
      ...(result.history_message_ids?.length
        ? [
            "已共享 " +
              String(result.history_message_ids.length / 2) +
              " 组旧问答。用 director history 查看。"
          ]
        : []),
      ...(result.director_chat
        ? [result.pending_turn_id ? "有一条问题等待外部助手回答。" : "可以用 director chat 提问。"]
        : []),
      result.allow.length
        ? `允许交回：${result.allow.map((k) => titles[k]).join("、")}。`
        : result.director_chat
          ? "可接话，不能另交候选稿或建议。"
          : "仅供阅读。"
    ].join("\n");
  }
  if (result.error_code === "director.turn_in_progress")
    return "还有一轮对话在进行，请输入 status 核对进度。";
  if (result.error_code === "director.turn_superseded")
    return "对话已有更新，请先看看新消息，再用 status 核对当前进度。";
  if (result.error_code === "director.message_id_conflict") return "这条消息已使用，请先核对原问题。";
  if (result.error_code === "project.invalid_transition") return "只有在灵感或大纲阶段才能发起这段讨论。";
  if (result.error_code === "cli.grant_invalid")
    return "尚未配对或授权已失效。请在作品网页核对配对码和授权范围。";
  if (result.error_code === "cli.basis_changed") return "原章或选定材料已变更，请回到网页重新核对并授权。";
  if (result.error_code === "cli.scope_denied")
    return "当前许可未包含此操作。需要读稿或交稿时，请在书内另行授权。";
  if (result.error_code === "request.invalid_cursor") return "共享范围或检索条件已变化，请从头查找。";
  if (result.error_code === "cli.resource_not_found" && action === "project.show")
    return "没有找到获准查看的这本书。";
  if (result.error_code === "content_safety.blocked") return "内容未通过检查，未交稿。请检查并修改后再交回。";
  if (result.error_code === "request.idempotency_conflict") return "这个操作号已有不同的内容，请核对原操作。";
  if (
    result.error_code === "request.idempotency_in_progress" ||
    result.error_code === "system.dependency_unavailable"
  )
    return "暂时无法确认结果，请输入 receipt 加上原操作号核对，不要重复交回。";
  if (result.error_code === "cli.resource_not_found")
    return action === "receipt"
      ? "本次授权下还没有这条回执。请核对操作号，稍后再查，不要重复交稿。"
      : "所选原件已找不到，请回到网页重新选择。";
  if (result.error_code === "gitea.unavailable") return "暂时读不到正式版，请稍后重试。";
  if (result.error_code === "request.body_too_large") return "内容过长，请缩短输入或在网页减少要分享的材料。";
  if (
    result.error_code === "request.validation_failed" &&
    (action === "director.chat" || action === "director.reply")
  )
    return "请核对问题或回答，内容不能为空。作者问题最多 4,000 字。";
  if (result.error_code === "request.validation_failed")
    return "请输入 status 查看授权，context 读取原文，submit 后加候选稿、讨论建议或审阅意见交稿，receipt 后加操作号核对，exit 退出。正文须有内容且不超过 50 万个字符。";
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
        : `本次配对码：${pairCode}\n仅在自己的作品网页确认。输入 status 查看授权。project list 列书目，project search 加书名查找，project show 加作品编号核对。\n在书内授权后用 context 读取原文，director history 查看获准的问答，director chat 提问，director reply 交回答案，submit 候选稿、submit 讨论建议或 submit 审阅意见交稿，receipt 加操作号核对，exit 退出。`
    );
    const human: Foreground | null = jsonl ? null : { print };
    const connection = { port, secret, signal: controller.signal };
    for await (const command of commands(lines(process.stdin), human)) {
      if (controller.signal.aborted) break;
      if ("error_code" in command) {
        await print(jsonl ? JSON.stringify(command) : explain(command));
        continue;
      }
      if (command.op === "exit") {
        await print(jsonl ? '{"ok":true}' : "已退出。");
        break;
      }
      let result: Result;
      if (command.op === "director.history") {
        result = await history(connection, command);
        if (human) {
          delete human.older;
          if ("messages" in result) {
            if (result.next_cursor) human.older = result.next_cursor;
            if (human.dialog)
              human.dialog = {
                revision: result.conversation_revision,
                pending: result.pending_turn?.turn_id ?? null
              };
          } else delete human.dialog;
        }
      } else if (command.op === "project.show") result = await project(connection, command.project_id);
      else if (command.op === "project.list" || command.op === "project.search") {
        result = await projects(connection, command);
        const visited = new Set<string>();
        while (human && "items" in result && result.next_cursor) {
          if (visited.has(result.next_cursor)) throw new Error("书目分页重复");
          visited.add(result.next_cursor);
          await human.print(explain(result));
          result = await projects(connection, { ...command, cursor: result.next_cursor });
        }
      } else if (
        command.op === "submit" ||
        command.op === "receipt" ||
        command.op === "director.chat" ||
        command.op === "director.reply"
      ) {
        if (human && command.op === "submit") await human.print("本次交稿的操作号 " + command.operation_id);
        if (human && (command.op === "director.chat" || command.op === "director.reply"))
          await human.print("本次对话的操作号 " + command.operation_id);
        try {
          if (command.op === "receipt") result = await receipt(connection, command.operation_id);
          else if (command.op === "director.chat" || command.op === "director.reply") {
            result = await sendTurn(connection, command);
            if (human && "operation" in result)
              human.dialog = {
                revision: result.conversation_revision,
                pending: result.operation === "cli.director.chat" ? result.turn_id : null
              };
          } else {
            const { operation_id, basis_id, kind, text, executor } = command;
            result = await submit(connection, operation_id, { basis_id, kind, text, executor });
          }
        } catch {
          controller.signal.throwIfAborted();
          // 断线不代表没有提交。保留进程及本次授权，绝不自行重试。
          result = { error_code: "system.dependency_unavailable" };
        }
      } else {
        result = command.op === "context" ? await context(connection) : await status(connection);
        if (human && command.op === "status") {
          delete human.dialog;
          delete human.basisId;
          delete human.older;
          if ("scope" in result && result.scope === "project" && result.conversation_revision !== undefined)
            human.dialog = {
              revision: result.conversation_revision,
              pending: result.pending_turn_id ?? null
            };
        }
        if (human && "basis_id" in result) human.basisId = result.basis_id;
      }
      await print(jsonl ? JSON.stringify(result) : explain(result, command.op));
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
