/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按服务端消息身份合并历史分页，生成只读时间线和可跨页解析的回复索引。
 */

import type { DirectorMessageResource } from "@narrative-maestro/shared";
import type { InfiniteData } from "@tanstack/react-query";

import type { DirectorHistoryPage } from "./api.ts";

type Message = Readonly<DirectorMessageResource>;
type UserMessage = Extract<Message, { role: "user" }>;
type DirectorMessage = Extract<Message, { role: "director" }>;
type ReplyTarget =
  | { readonly kind: "unresolved"; readonly userId: string }
  | { readonly kind: "paired"; readonly user: UserMessage };

export class DirectorHistoryIntegrityError extends Error {
  override readonly name = "DirectorHistoryIntegrityError";

  constructor(
    readonly reason: "invalid_page_chain" | "conflicting_message" | "missing_target" | "invalid_target",
    readonly messageId?: string
  ) {
    super(`Director 历史校验失败（${reason}）`);
  }
}

export function recordDirectorPageCursor(seen: Set<string | null>, page: DirectorHistoryPage): void {
  seen.add(page.cursor);
  if (page.next_cursor !== null && seen.has(page.next_cursor)) {
    throw new DirectorHistoryIntegrityError("invalid_page_chain");
  }
}

function sameMessage(a: Message, b: Message): boolean {
  // 两行均经同一个 strict wire schema 校验，每个字段都是标量；重复 ID 必须保留完整原文及信封。
  return Object.entries(a).every(([field, value]) => Reflect.get(b, field) === value);
}

export class DirectorHistory {
  readonly messages: readonly Message[];
  readonly #byId = new Map<string, Message>();
  readonly #targets = new Map<string, ReplyTarget>();

  constructor({ pages, pageParams }: InfiniteData<DirectorHistoryPage, string | null>) {
    if (pages.length !== pageParams.length) throw new DirectorHistoryIntegrityError("invalid_page_chain");
    const seenCursors = new Set<string | null>();
    let nextCursor: string | null = null;
    for (const [index, page] of pages.entries()) {
      if (
        pageParams[index] !== nextCursor ||
        page.cursor !== nextCursor ||
        (index > 0 && nextCursor === null)
      ) {
        throw new DirectorHistoryIntegrityError("invalid_page_chain");
      }
      recordDirectorPageCursor(seenCursors, page);
      nextCursor = page.next_cursor;
      for (const message of page.items) {
        const previous = this.#byId.get(message.id);
        if (previous === undefined) this.#byId.set(message.id, Object.freeze({ ...message }));
        else if (!sameMessage(previous, message))
          throw new DirectorHistoryIntegrityError("conflicting_message", message.id);
      }
    }

    // 按 ID 合并重叠页后，同一 task 最多各有一条 user 和 Director，每个 user 也只能被回复一次。
    const userTasks = new Set<string>();
    const repliesByTask = new Map<string, DirectorMessage>();
    const repliedTo = new Set<string>();
    for (const message of this.#byId.values()) {
      if (message.role === "user") {
        if (userTasks.has(message.task_id)) {
          throw new DirectorHistoryIntegrityError("conflicting_message", message.id);
        }
        userTasks.add(message.task_id);
        continue;
      }
      if (repliedTo.has(message.reply_to_message_id)) {
        throw new DirectorHistoryIntegrityError("invalid_target", message.id);
      }
      repliedTo.add(message.reply_to_message_id);
      if (repliesByTask.has(message.task_id)) {
        throw new DirectorHistoryIntegrityError("conflicting_message", message.id);
      }
      repliesByTask.set(message.task_id, message);
      const target = this.#byId.get(message.reply_to_message_id);
      if (target === undefined) continue;
      // 服务端以 user 为锚点推进会话 revision 后写入回复。目标已加载时才能核对这条先后关系。
      if (
        target.role !== "user" ||
        target.task_id !== message.task_id ||
        target.sequence >= message.sequence
      ) {
        throw new DirectorHistoryIntegrityError("invalid_target", message.id);
      }
      this.#targets.set(message.id, Object.freeze({ kind: "paired", user: target }));
    }

    // target ID 未出现但同 task 的 user 已加载时，唯一约束已排除后续页补齐该 target 的可能。
    for (const reply of repliesByTask.values()) {
      if (this.#targets.has(reply.id)) continue;
      if (userTasks.has(reply.task_id)) throw new DirectorHistoryIntegrityError("invalid_target", reply.id);
      if (nextCursor === null) throw new DirectorHistoryIntegrityError("missing_target", reply.id);
      this.#targets.set(reply.id, Object.freeze({ kind: "unresolved", userId: reply.reply_to_message_id }));
    }
    this.messages = Object.freeze(
      [...this.#byId.values()].sort(
        (a, b) => a.sequence - b.sequence || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      )
    );
    Object.freeze(this);
  }

  messageById(id: string): Message | undefined {
    return this.#byId.get(id);
  }

  replyTarget(replyId: string): ReplyTarget | undefined {
    return this.#targets.get(replyId);
  }
}
