/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：前台与分次命令共享中文显示，保留历史原件署名并转义终端控制符。
 */

import { fstatSync } from "node:fs";
import { Socket } from "node:net";
import type { Writable } from "node:stream";
import { cliExecutorLabel, type CliProject, type CliOriginal } from "@narrative-maestro/shared";
import type { Command } from "./commands.ts";
import type { Result } from "./results.ts";
import { uncertainWrite } from "./receipts.ts";

// Node 的 process.stdout.destroy() 会保留底层句柄。前台独占 POSIX 输出管道，
// 让取消直接关闭管道，挂起的写回调才能收敛。文件和终端仍用标准流。
export function foregroundPrinter(
  signal: AbortSignal,
  stop: () => void
): {
  readonly failed: boolean;
  readonly print: (text: string) => Promise<void>;
} {
  const stat = process.platform === "win32" ? undefined : fstatSync(1);
  const pipe =
    stat?.isFIFO() || stat?.isSocket() ? new Socket({ fd: 1, readable: false, writable: true }) : undefined;
  const output = pipe ?? process.stdout;
  // 主动退出也会关闭管道。只把取消前发生的输出错误记为失败，不能向坏流补写错误帧。
  let failed = false;
  const fail = () => {
    if (signal.aborted || failed) return;
    failed = true;
    stop();
  };
  output.once("error", fail);
  signal.addEventListener(
    "abort",
    () => {
      output.off("error", fail);
      pipe?.destroy();
    },
    { once: true }
  );
  return {
    get failed() {
      return failed;
    },
    print: async (text) => {
      signal.throwIfAborted();
      try {
        await print(text, output);
      } catch (cause) {
        fail();
        throw cause;
      }
      signal.throwIfAborted();
    }
  };
}

export function print(text: string, output: Writable = process.stdout): Promise<void> {
  return new Promise((resolve, reject) => {
    output.write(text + "\n", (err) => {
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
    case "third_person_limited":
      return "第三人称限知视角";
    case "third_person_omniscient":
      return "第三人称全知视角";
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
      author_note: "写作要求",
      ending: "结尾",
      ending_hook: "结尾悬念",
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
function bookLine(item: CliProject): string {
  return `《${safe(item.title).replace(/\s/gu, " ")}》 · ${new Date(item.updated_at).toLocaleString("zh-CN")} 更新 · 作品编号 ${item.project_id}`;
}
const titles = { draft: "候选稿", discussion: "讨论建议", review_note: "审阅意见" };
function nextPage(op: "project.list" | "project.search" | "director.history", cursor: string): string {
  const search = op === "project.search" ? "和原搜索词 q" : "";
  return `还有下一页。再次运行 ${op.replace(".", " ")}，从标准输入提供单行 JSON，保留原委托编号 session_id${search}，并设置 "op":"${op}" 和 "cursor":${JSON.stringify(cursor)}。`;
}
export function explain(
  result: Result,
  action?: Command["op"],
  mode: "foreground" | "independent" = "foreground"
): string {
  const single = mode === "independent";
  const status = single ? "auth status" : "status";
  if ("state" in result && result.state === "pending")
    return "等待作者在网页确认，有效期至 " + result.pending_until;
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
    if (result.next_cursor)
      output.push(
        single
          ? nextPage("director.history", result.next_cursor)
          : "用 director history earlier 查看较早的问答。"
      );
    return output.join("\n\n");
  }
  if ("operation" in result) {
    if (result.operation === "cli.director.chat")
      return `已提交问题「${safe(result.content)}」。${action === "receipt" ? "请用 " + status + " 核对当前进度。" : "等外部助手回答。"}对话编号 ${result.operation_id}。`;
    return `${cliExecutorLabel(result.executor)} 的回答已保存到 Director 对话。对话编号 ${result.operation_id}。`;
  }
  if ("items" in result) {
    const output = result.items.map(bookLine);
    if (single && result.next_cursor)
      output.push(nextPage(action === "project.search" ? action : "project.list", result.next_cursor));
    return output.join("\n") || "获准的书目中没有找到匹配的作品。";
  }
  if ("scope" in result && result.scope === "catalog")
    return `已获准查找书名，有效至 ${new Date(result.expires_at).toLocaleString("zh-CN")}。请使用 project list 或 project search${single ? "，书名从标准输入提供" : " 加书名"}。读稿需要重新配对。`;
  if ("project_id" in result && !("scope" in result) && !("contribution_id" in result))
    return bookLine(result);
  if ("contribution_id" in result) {
    const author = cliExecutorLabel(result.executor);
    if (action === "receipt") {
      const time = new Date(result.created_at).toLocaleString("zh-CN");
      return `已核对，${time} 已收到${author}的${titles[result.kind]}。本次查询不会改稿。交稿编号 ${result.operation_id}。`;
    }
    return `已收到${author}的${titles[result.kind]}。原稿未改动。交稿编号 ${result.operation_id}。`;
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
        ? `可以提交：${result.allow.map((k) => titles[k]).join("、")}。`
        : result.director_chat
          ? "可继续对话，未获准另交候选稿或建议。"
          : "仅供阅读。"
    ].join("\n");
  }
  if (result.error_code === "director.turn_in_progress")
    return "还有一轮对话在进行，请用 " + status + " 核对进度。";
  if (result.error_code === "director.turn_superseded")
    return "对话已有更新，请先看看新消息，再用 " + status + " 核对当前进度。";
  if (result.error_code === "director.message_id_conflict") return "这条消息已使用，请先核对原问题。";
  if (result.error_code === "project.invalid_transition") return "只有在灵感或大纲阶段才能发起这段讨论。";
  if (result.error_code === "cli.grant_invalid")
    return "尚未获得授权或授权已失效。请在作品网页核对作品分享码和授权范围。";
  if (result.error_code === "cli.basis_changed") return "章节或所选材料已更新，请在作品页重新选择并授权。";
  if (result.error_code === "cli.scope_denied")
    return "当前许可未包含此操作。需要读稿或交稿时，请在书内另行授权。";
  if (result.error_code === "request.invalid_cursor") return "共享范围或检索条件已变化，请从头查找。";
  if (result.error_code === "cli.resource_not_found" && action === "project.show")
    return "没有找到获准查看的这本书。";
  if (result.error_code === "content_safety.blocked") return "内容未通过检查，未交稿。请检查并修改后再交回。";
  if (result.error_code === "request.idempotency_conflict")
    return "这个编号对应的是另一份内容。请查看之前的提交记录。";
  if (
    result.error_code === "request.idempotency_in_progress" ||
    result.error_code === "system.dependency_unavailable" ||
    ((action === "submit" ||
      action === "director.chat" ||
      action === "director.reply" ||
      action === "receipt") &&
      uncertainWrite(result.error_code))
  )
    return single
      ? "暂时无法确认结果。若已有未确认的交稿或问答，请用 receipt 查回，原委托编号和原操作号从标准输入提供。请勿重投。"
      : "还无法确认提交结果。输入 receipt 和原来的编号查看进度，不要重复提交。";
  if (result.error_code === "cli.resource_not_found")
    return action === "receipt"
      ? "暂时查不到这次提交。请检查编号，稍后再查，不要重复交稿。"
      : "找不到所选材料，请在作品页重新选择。";
  if (result.error_code === "gitea.unavailable") return "暂时读不到正式版，请稍后重试。";
  if (result.error_code === "request.body_too_large") return "内容过长，请缩短输入或在网页减少要分享的材料。";
  if (
    result.error_code === "request.validation_failed" &&
    (action === "director.chat" || action === "director.reply")
  )
    return "请核对问题或回答，内容不能为空。作者问题最多 4,000 字。";
  if (single && result.error_code === "request.validation_failed")
    return "请核对标准输入中的一条命令。查看授权请用 auth status。";
  if (result.error_code === "request.validation_failed")
    return "请检查命令和内容。输入 status 查看授权，receipt 加编号查看结果。交稿内容不能为空，最多 50 万个字符。";
  return "无法确认授权状态，请在作品页查看「外部助手」。";
}
