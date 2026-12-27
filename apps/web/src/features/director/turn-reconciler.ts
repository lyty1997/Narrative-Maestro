/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将一次冻结的 Director 发送意图、同步响应与历史观察归约为可展示的消息对及一次性效果。
 */

import {
  DirectorMessageCreateRequestSchema,
  DirectorMessageCreateResponseSchema,
  DirectorMessageResourceSchema,
  type DirectorMessageCreateRequest,
  type DirectorMessageResource,
  type ErrorCode
} from "@narrative-maestro/shared";

import type { IdempotencyKey } from "../../api/idempotency.ts";
import { equalOperationJson, freezeOperationJson } from "../../api/operation-utils.ts";
import {
  DirectorHistoryIntegrityError,
  DirectorMessageIndex,
  requireCompleteDirectorTargets,
  type DirectorHistorySnapshot
} from "./message-index.ts";

// PG 的 uuid 以小写回读；首次发送与同 key 重放共用同一份规范化正文。
const DirectorTurnBodySchema = DirectorMessageCreateRequestSchema.extend({
  client_message_id: DirectorMessageCreateRequestSchema.shape.client_message_id.toLowerCase()
});

interface DirectorTurnIntent {
  readonly key: IdempotencyKey;
  readonly body: Readonly<DirectorMessageCreateRequest>;
}
type Start = DirectorTurnIntent & { readonly type: "optimistic_started" };
type Message = Readonly<DirectorMessageResource>;
type User = Extract<Message, { role: "user" }>;
type Reply = Extract<Message, { role: "director" }>;
type OptimisticUser = Pick<User, "id" | "client_message_id" | "role" | "content">;
// 调用方交入收到的 JSON。半响应和错误 mode 也需要经过同一个对账入口。
interface SyncEvent {
  readonly type: "sync_response";
  readonly response: unknown;
}
type Observation =
  | SyncEvent
  // 成功取同一 #217 投影的两个字段；若索引拒绝了 GET，则取其完整性错误携带的原始 snapshot。
  | ({ readonly type: "authoritative_pages_merged" } & DirectorHistorySnapshot);
interface Rejection {
  readonly type: "failed_final";
  readonly reason?: ErrorCode;
}
type LocalOutcome =
  | Rejection
  | { readonly type: "processing" | "outcome_unknown" }
  | { readonly type: "retryable"; readonly removeOptimistic?: boolean };
export type DirectorTurnEvent =
  Start | Observation | LocalOutcome | { readonly type: "reconciliation_resumed" };

type ConflictReason =
  | DirectorHistoryIntegrityError["reason"]
  | "intent_mismatch"
  | "invalid_response"
  | "inconsistent_settlement";
interface Conflict {
  readonly reason: ConflictReason;
  readonly messageId?: string;
  /** intent 与 history 保留上一次有效证据；event 保留本次被拒绝的原始信封，仅供本地诊断。 */
  readonly event: Start | Observation | Rejection;
}
type TurnOutcome =
  | {
      readonly status: "optimistic" | "pending_reply" | "succeeded" | LocalOutcome["type"];
      readonly conflict: null;
    }
  | { readonly status: "conflict"; readonly conflict: Conflict };
// view 仅表示落库证据，status 还表示本地传输结局。user 已落库和「本次重试失败」可以同时成立。
type TurnView =
  | { readonly kind: "absent"; readonly user: null; readonly reply: null }
  | { readonly kind: "optimistic"; readonly user: OptimisticUser; readonly reply: null }
  | { readonly kind: "pending_reply"; readonly user: User; readonly reply: null }
  | { readonly kind: "paired"; readonly user: User; readonly reply: Reply };
export type DirectorTurnState = TurnOutcome & {
  readonly intent: DirectorTurnIntent;
  /** 只有本次请求能提供 key 的结局；GET 中没有幂等 key。 */
  readonly settlement: Rejection | { readonly type: "sync_response"; readonly taskId: string } | null;
  readonly invalidResponse: {
    readonly event: SyncEvent;
    readonly taskId: string | undefined;
    readonly rows: DirectorMessageIndex;
  } | null;
  readonly history: DirectorMessageIndex;
  readonly view: TurnView;
  readonly unresolved: Reply | null;
};
export interface DirectorTurnReduction {
  readonly state: DirectorTurnState;
  /** pair_confirmed 表示首次对上了两行。调用方需要当前 key 的服务端结局时读取 settlement。 */
  readonly effects: readonly {
    readonly type: "pair_confirmed" | "report_conflict" | "reconcile_invalid_response";
  }[];
}

function optimisticView(body: DirectorTurnIntent["body"]): Extract<TurnView, { kind: "optimistic" }> {
  const user = Object.freeze({
    role: "user",
    id: body.client_message_id,
    client_message_id: body.client_message_id,
    content: body.content
  });
  return Object.freeze({ kind: "optimistic", user, reply: null });
}

/** 一个实例只接收同一项目、同一发送意图的事件。生成 ID、key 以及发送/继续对账均由调用方持有。 */
export function startDirectorTurn(event: Start): DirectorTurnState {
  if (!event.key.startsWith("director.message.create:"))
    throw new TypeError("Director 发送意图的幂等 key 作用域不符");
  const body = DirectorTurnBodySchema.parse(event.body);
  freezeOperationJson(body);
  return Object.freeze({
    status: "optimistic",
    conflict: null,
    settlement: null,
    invalidResponse: null,
    intent: Object.freeze({ key: event.key, body }),
    history: new DirectorMessageIndex([]),
    view: optimisticView(body),
    unresolved: null
  });
}

function freezeEvidence<T extends Conflict["event"]>(event: T): T {
  // 未通过 schema 的信封也必须按原样留证，尤其不能让缺失的回复在拷贝时变成空对象。
  const copy = structuredClone(event);
  function freeze(value: unknown): void {
    if (!value || typeof value !== "object" || Object.isFrozen(value)) return;
    Object.freeze(value);
    for (const field of Object.values(value)) freeze(field);
  }
  freeze(copy);
  return copy;
}

function conflict(
  state: DirectorTurnState,
  event: Conflict["event"],
  reason: ConflictReason,
  messageId?: string
): DirectorTurnState {
  return Object.freeze({
    ...state,
    status: "conflict",
    conflict: Object.freeze({
      reason,
      ...(messageId === undefined ? {} : { messageId }),
      event: freezeEvidence(event)
    })
  });
}

type OpenState = Exclude<DirectorTurnState, { status: "conflict" }>;

/** 坏响应中通过单行校验的证据只能用于核对。两份半响应也不能拼成一次成功。 */
function checkIncompleteResponse(state: OpenState, event: SyncEvent): DirectorTurnState {
  const raw = event.response;
  const field = (name: string): unknown =>
    raw && typeof raw === "object" ? Reflect.get(raw, name) : undefined;
  // 先辨认行、再检验它所在的槽位，否则错放的完整行会被当成缺字段。
  const user = DirectorMessageResourceSchema.safeParse(field("user_message")).data;
  const reply = DirectorMessageResourceSchema.safeParse(field("assistant_message")).data;
  const headerTask = DirectorMessageCreateResponseSchema.shape.task_id.safeParse(field("task_id")).data;
  const { client_message_id: id, content } = state.intent.body;
  if (
    (user &&
      (user.role !== "user" ||
        user.id !== id ||
        user.content !== content ||
        !equalOperationJson(user.workspace, state.intent.body.workspace))) ||
    (reply && (reply.role !== "director" || reply.reply_to_message_id !== id))
  )
    return conflict(state, event, "intent_mismatch", id);
  const previous = state.invalidResponse;
  const taskIds = [previous?.taskId, headerTask, user?.task_id, reply?.task_id].filter(
    (value) => value !== undefined
  );
  if (new Set(taskIds).size > 1) return conflict(state, event, "invalid_response", id);
  const taskId = taskIds[0];
  const validRows = [user, reply].filter((row) => row !== undefined);
  const rows = previous ? previous.rows.merge(validRows) : new DirectorMessageIndex(validRows);
  if (!matchesIncompleteResponse(state.history, rows, taskId, id))
    return conflict(state, event, "intent_mismatch", id);
  if (rows === previous?.rows && taskId === previous.taskId) return state;
  return Object.freeze({
    ...state,
    invalidResponse: Object.freeze({ event: previous?.event ?? freezeEvidence(event), taskId, rows })
  });
}

function matchesIncompleteResponse(
  history: DirectorMessageIndex,
  rows: DirectorMessageIndex,
  taskId: string | undefined,
  userId: string
): boolean {
  // 复用历史索引检查同一 ID 的完整信封以及 reply/task 唯一性。缺失的行不进入展示历史。
  history.merge(rows.messages);
  return (
    taskId === undefined ||
    history.messages.every((message) => {
      // 本轮所有行都属于该任务，且该任务不能同时为另一条 user 生成消息。
      const target = message.role === "user" ? message.id : message.reply_to_message_id;
      return (target === userId) === (message.task_id === taskId);
    })
  );
}

function observe(state: OpenState, event: Observation): DirectorTurnState {
  const { body } = state.intent;
  let incoming: readonly Message[];
  let settlement = state.settlement;
  if (event.type === "sync_response") {
    const parsed = DirectorMessageCreateResponseSchema.safeParse(event.response);
    if (!parsed.success) {
      // 共享 schema 的 custom issue 表示 ID、顶层 task 或回复引用已经相互矛盾。
      if (parsed.error.issues.some((issue) => issue.code === "custom"))
        return conflict(state, event, "invalid_response");
      return checkIncompleteResponse(state, event);
    }
    if (parsed.data.user_message.id !== body.client_message_id)
      return conflict(state, event, "intent_mismatch", parsed.data.user_message.id);
    if (settlement?.type === "failed_final") return conflict(state, event, "inconsistent_settlement");
    settlement ??= Object.freeze({ type: "sync_response", taskId: parsed.data.task_id });
    incoming = [parsed.data.user_message, parsed.data.assistant_message];
  } else {
    incoming = event.messages;
  }

  const history = state.history.merge(incoming);
  if (event.type === "authoritative_pages_merged" && !event.hasNextPage)
    requireCompleteDirectorTargets(incoming);
  const diagnostic = state.invalidResponse;
  if (
    diagnostic &&
    !matchesIncompleteResponse(history, diagnostic.rows, diagnostic.taskId, body.client_message_id)
  )
    return conflict(state, event, "intent_mismatch", body.client_message_id);
  if (history === state.history && settlement === state.settlement) return state;
  const user = history.messageById(body.client_message_id);
  if (
    user &&
    (user.role !== "user" ||
      user.content !== body.content ||
      !equalOperationJson(user.workspace, body.workspace))
  )
    return conflict(state, event, "intent_mismatch", user.id);
  const candidate = history.replyToUser(body.client_message_id) ?? null;
  let view = state.view;
  if (user && (user !== view.user || candidate !== view.reply)) {
    view = candidate
      ? Object.freeze({ kind: "paired", user, reply: candidate })
      : Object.freeze({ kind: "pending_reply", user, reply: null });
  }
  // 只接受单调增加的权威证据。部分 GET、过时的空首页和传输状态都不能撤销已经提交的行。
  const status =
    view.kind === "paired" && settlement?.type !== "failed_final"
      ? "succeeded"
      : user && state.status === "optimistic"
        ? "pending_reply"
        : state.status;
  return Object.freeze({
    ...state,
    status,
    settlement,
    conflict: null,
    history,
    view,
    unresolved: user ? null : candidate
  });
}

function nextState(state: DirectorTurnState, event: DirectorTurnEvent): DirectorTurnState {
  if (state.status === "conflict") return state;
  switch (event.type) {
    case "optimistic_started": {
      const body = DirectorTurnBodySchema.safeParse(event.body);
      return body.success &&
        state.intent.key === event.key &&
        equalOperationJson(state.intent.body, body.data)
        ? state
        : conflict(state, event, "intent_mismatch");
    }
    case "sync_response":
    case "authoritative_pages_merged":
      try {
        return observe(state, event);
      } catch (error) {
        if (error instanceof DirectorHistoryIntegrityError)
          return conflict(state, event, error.reason, error.messageId);
        throw error;
      }
    case "reconciliation_resumed":
      // 用户显式继续仅重开原身份的 GET 对账窗口，不能据此宣称服务器已经落库或补一条乐观行。
      return state.status === "outcome_unknown" ? Object.freeze({ ...state, status: "processing" }) : state;
    case "failed_final":
      if (state.settlement?.type === "sync_response") {
        return event.reason === undefined ? state : conflict(state, event, "inconsistent_settlement");
      }
      if (state.settlement?.type === "failed_final") {
        if (event.reason === undefined || event.reason === state.settlement.reason) return state;
        if (state.settlement.reason !== undefined) return conflict(state, event, "inconsistent_settlement");
      }
      return Object.freeze({
        ...state,
        status: "failed_final",
        settlement: Object.freeze({ ...event }),
        view:
          state.view.kind === "optimistic"
            ? Object.freeze({ kind: "absent", user: null, reply: null })
            : state.view
      });
    case "processing":
    case "retryable":
    case "outcome_unknown": {
      if (state.status === "succeeded" || state.status === "failed_final") return state;
      if (state.status === "outcome_unknown" && (event.type === "processing" || event.type === "retryable"))
        return state;
      // 已落库的 user 始终保留；未落库时按 controller 对本次错误的分类撤下乐观行，冻结身份仍可显式复用。
      let view = state.view;
      if (view.kind === "optimistic" && event.type === "retryable" && event.removeOptimistic) {
        view = Object.freeze({ kind: "absent", user: null, reply: null });
      } else if (view.kind === "absent" && event.type === "processing") {
        view = optimisticView(state.intent.body);
      }
      if (event.type === state.status && view === state.view) return state;
      return Object.freeze({ ...state, status: event.type, view });
    }
  }
}

export function reduceDirectorTurn(
  state: DirectorTurnState,
  event: DirectorTurnEvent
): DirectorTurnReduction {
  const next = nextState(state, event);
  if (next.status !== state.status) {
    if (next.status === "succeeded") return { state: next, effects: [{ type: "pair_confirmed" }] };
    if (next.status === "conflict") return { state: next, effects: [{ type: "report_conflict" }] };
  }
  if (
    !state.invalidResponse &&
    next.invalidResponse &&
    next.status !== "succeeded" &&
    next.status !== "failed_final" &&
    next.status !== "outcome_unknown"
  )
    return { state: next, effects: [{ type: "reconcile_invalid_response" }] };
  return { state: next, effects: [] };
}
