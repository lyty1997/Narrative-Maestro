/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按完整信封合并 Director 权威消息，并在历史分页和本地回合之间共享配对不变量。
 */

import type { DirectorMessageResource } from "@narrative-maestro/shared";
import { equalOperationJson, freezeOperationJson } from "../../api/operation-utils.ts";

type Message = Readonly<DirectorMessageResource>;
type UserMessage = Extract<Message, { role: "user" }>;
type DirectorMessage = Extract<Message, { role: "director" }>;
type ReplyTarget =
  | { readonly kind: "unresolved"; readonly userId: string }
  | { readonly kind: "paired"; readonly user: UserMessage };

export class DirectorHistoryIntegrityError extends Error {
  override readonly name = "DirectorHistoryIntegrityError";
  readonly #snapshot: DirectorHistorySnapshot | undefined;

  constructor(
    readonly reason: "invalid_page_chain" | "conflicting_message" | "missing_target" | "invalid_target",
    readonly messageId?: string,
    snapshot?: DirectorHistorySnapshot
  ) {
    super(`Director 历史校验失败（${reason}）`);
    if (snapshot) {
      this.#snapshot = Object.freeze({
        messages: Object.freeze(snapshot.messages.map(freezeMessage)),
        hasNextPage: snapshot.hasNextPage,
        ...(snapshot.includesWorkspace === undefined ? {} : { includesWorkspace: snapshot.includesWorkspace })
      });
    }
  }

  /** 仅当 GET 行校验失败时由分页入口附带；聊天正文不能进入可枚举错误字段或日志。 */
  get snapshot(): DirectorHistorySnapshot | undefined {
    return this.#snapshot;
  }
}

export interface DirectorHistorySnapshot {
  readonly messages: readonly Message[];
  readonly hasNextPage: boolean;
  /** false 表示不带章节信息的旧投影，不能核实本章委托。 */
  readonly includesWorkspace?: boolean;
}

function freezeMessage(message: Message): Message {
  const copy = Object.isFrozen(message) ? message : structuredClone(message);
  freezeOperationJson(copy);
  return copy;
}

function sameMessage(a: Message, b: Message): boolean {
  // 同一行可以分别来自 POST 与历史 GET，选段与候选引用也要按值比较。
  return equalOperationJson(a, b);
}

/** 普通和带来源的历史不含章节扩展，只让同一投影的完整信封互相比较。 */
export function plainDirectorMessage(message: Message): Message {
  if (message.role === "user" && message.workspace) {
    const plain = { ...message };
    delete plain.workspace;
    return plain;
  }
  if (message.role === "director" && message.proposal) {
    const plain = { ...message };
    delete plain.proposal;
    return plain;
  }
  return message;
}

/** 只有本次完整 GET 涵盖的行能证明其 target 缺失；较早的空 GET 不能否定别次观察到的消息。 */
export function requireCompleteDirectorTargets(messages: readonly Message[]): void {
  const ids = new Set(messages.map((message) => message.id));
  for (const message of messages) {
    if (message.role === "director" && !ids.has(message.reply_to_message_id)) {
      throw new DirectorHistoryIntegrityError("missing_target", message.id);
    }
  }
}

export class DirectorMessageIndex {
  readonly messages: readonly Message[];
  readonly #byId = new Map<string, Message>();
  readonly #targets = new Map<string, ReplyTarget>();
  readonly #repliesByUser = new Map<string, DirectorMessage>();

  constructor(messages: Iterable<Message>) {
    for (const message of messages) {
      const previous = this.#byId.get(message.id);
      if (previous === undefined) this.#byId.set(message.id, freezeMessage(message));
      else if (!sameMessage(previous, message))
        throw new DirectorHistoryIntegrityError("conflicting_message", message.id);
    }

    // 按 ID 合并重叠页后，同一 task 最多各有一条 user 和 Director，每个 user 也只能被回复一次。
    const userTasks = new Set<string>();
    const repliesByTask = new Map<string, DirectorMessage>();
    for (const message of this.#byId.values()) {
      if (message.role === "user") {
        if (message.id !== message.client_message_id || userTasks.has(message.task_id)) {
          throw new DirectorHistoryIntegrityError("conflicting_message", message.id);
        }
        userTasks.add(message.task_id);
        continue;
      }
      if (this.#repliesByUser.has(message.reply_to_message_id)) {
        throw new DirectorHistoryIntegrityError("invalid_target", message.id);
      }
      this.#repliesByUser.set(message.reply_to_message_id, message);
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
        target.sequence >= message.sequence ||
        (message.proposal && (!target.workspace || target.workspace.action === "discuss"))
      ) {
        throw new DirectorHistoryIntegrityError("invalid_target", message.id);
      }
      this.#targets.set(message.id, Object.freeze({ kind: "paired", user: target }));
    }

    // target ID 未出现但同 task 的 user 已加载时，唯一约束已排除后续页补齐该 target 的可能。
    for (const reply of repliesByTask.values()) {
      if (this.#targets.has(reply.id)) continue;
      if (userTasks.has(reply.task_id)) throw new DirectorHistoryIntegrityError("invalid_target", reply.id);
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

  replyToUser(userId: string): DirectorMessage | undefined {
    return this.#repliesByUser.get(userId);
  }

  merge(messages: readonly Message[]): DirectorMessageIndex {
    const unchanged = messages.every((message) => {
      const existing = this.#byId.get(message.id);
      return existing !== undefined && sameMessage(existing, message);
    });
    return unchanged ? this : new DirectorMessageIndex([...this.messages, ...messages]);
  }

  replyTarget(replyId: string): ReplyTarget | undefined {
    return this.#targets.get(replyId);
  }
}
