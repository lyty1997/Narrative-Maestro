/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实主会话消息契约检验乐观意图对账在乱序、重放与矛盾证据下的可见结果。
 */

import { readFileSync } from "node:fs";

import {
  DirectorAssistantMessageResourceSchema,
  DirectorMessageCreateRequestSchema,
  DirectorMessageCreateResponseSchema,
  DirectorUserMessageResourceSchema,
  type DirectorMessageResource
} from "@narrative-maestro/shared";
import { describe, expect, it } from "vitest";

import { parseIdempotencyKey } from "../../apps/web/src/api/idempotency.ts";
import {
  DirectorHistory,
  DirectorHistoryIntegrityError
} from "../../apps/web/src/features/director/history.ts";
import {
  reduceDirectorTurn,
  startDirectorTurn
} from "../../apps/web/src/features/director/turn-reconciler.ts";

function id(n: number): string {
  return `018f0000-0000-7000-8000-${String(n).padStart(12, "0")}`;
}

const key = parseIdempotencyKey(`director.message.create:${id(100)}`);
const body = DirectorMessageCreateRequestSchema.parse({
  client_message_id: id(1),
  content: "  让她找到出海的理由。  ",
  response_mode: "sync"
});
const user = DirectorUserMessageResourceSchema.parse({
  id: body.client_message_id,
  client_message_id: body.client_message_id,
  role: "user",
  content: body.content,
  sequence: 71,
  task_id: id(20),
  reply_to_message_id: null,
  created_at: "2026-09-02T10:00:00Z"
});
const reply = DirectorAssistantMessageResourceSchema.parse({
  id: id(2),
  role: "director",
  content: "她出海是为了找回失踪的妹妹。",
  sequence: 77,
  task_id: user.task_id,
  client_message_id: null,
  reply_to_message_id: user.id,
  created_at: "2026-09-01T10:00:00Z"
});
const neighbor = DirectorUserMessageResourceSchema.parse({
  ...user,
  id: id(3),
  client_message_id: id(3),
  sequence: 75,
  task_id: id(21),
  content: "另一轮对话"
});
const response = DirectorMessageCreateResponseSchema.parse({
  mode: "sync",
  user_message: user,
  assistant_message: reply,
  task_id: user.task_id
});
const start = { type: "optimistic_started", key, body } as const;
const sync = { type: "sync_response", response } as const;

function pages(messages: readonly DirectorMessageResource[], hasNextPage = true) {
  return { type: "authoritative_pages_merged", messages, hasNextPage } as const;
}
function advance(
  state: ReturnType<typeof startDirectorTurn>,
  event: Parameters<typeof reduceDirectorTurn>[1]
) {
  return reduceDirectorTurn(state, event).state;
}

describe("Director 消息 UUID 的规范化", () => {
  const uppercase = { ...start, body: { ...body, client_message_id: user.id.toUpperCase() } };

  it("首次冻结待发送正文和乐观行时使用数据库回读的 UUID 表示", () => {
    const state = startDirectorTurn(uppercase);
    expect(state.intent.body).toEqual(body);
    expect(state.view.user).toMatchObject({ id: user.id, client_message_id: user.id });
  });

  it("同 key 重放接受同一 UUID 的大小写变换", () => {
    for (const [first, replay] of [
      [start, uppercase],
      [uppercase, start]
    ] as const) {
      const state = startDirectorTurn(first);
      expect(reduceDirectorTurn(state, replay)).toEqual({ state, effects: [] });
    }
  });

  it.each([sync, pages([user, reply], false)])("大写输入与 $type 小写回包确认同一对", (event) => {
    const confirmed = reduceDirectorTurn(startDirectorTurn(uppercase), event);
    expect(confirmed.state.status).toBe("succeeded");
    expect(confirmed.state.view).toMatchObject({ kind: "paired", user, reply });
    expect(confirmed.effects).toEqual([{ type: "pair_confirmed" }]);
  });
});

const fromGet = [pages([user]), pages([reply]), sync] as const;

describe("Director turn 乱序与重放", () => {
  it("乐观行仅使用规范化的冻结意图，无服务端序号、任务、回复目标或时间", () => {
    const request = { ...body, content: `  ${body.content}  ` };
    const before = startDirectorTurn({ ...start, body: request });
    request.content = "用户刚编辑的另一段输入";
    expect(before.intent).toMatchObject({ key, body });
    expect(before.status).toBe("optimistic");
    expect(before.view).toMatchObject({ kind: "optimistic", reply: null });
    expect(before.view.user).toEqual({
      id: body.client_message_id,
      client_message_id: body.client_message_id,
      role: "user",
      content: "让她找到出海的理由。"
    });
    expect(before.history.messages).toEqual([]);
    expect(advance(before, start)).toEqual(before);
    expect(advance(before, sync).status).toBe("succeeded");
  });

  it("拒绝用另一种持久操作的 key 启动发送", () => {
    expect(() =>
      startDirectorTurn({ ...start, key: parseIdempotencyKey(`project.create:${id(100)}`) })
    ).toThrow(TypeError);
  });

  it.each([
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0]
  ] as const)("user GET、reply GET、sync 按 %i/%i/%i 到达均收敛同一对", (i, j, k) => {
    let state = startDirectorTurn(start);
    for (const index of [i, j, k]) state = advance(state, fromGet[index]);
    expect(state.status).toBe("succeeded");
    expect(state.view).toMatchObject({ user, reply });
    expect(state.unresolved).toBeNull();
    expect(state.history.messages).toEqual([user, reply]);
    // 模拟后续反复重读首页、收到空的旧快照和同 key 成功回放。
    for (let replay = 0; replay < 8; replay++) {
      for (const event of [pages([]), pages([{ ...reply }, { ...user }]), sync]) {
        state = advance(state, event);
        expect(state.status).toBe("succeeded");
        expect(state.history.messages).toEqual([user, reply]);
        expect(state.view).toMatchObject({ user, reply });
      }
    }
  });

  it("沿 #217 实际分页投影，先读到回复时保留 unresolved，补齐旧页才认作配对", () => {
    const first = { cursor: null, next_cursor: "older", items: [reply, neighbor] };
    const last = { cursor: "older", next_cursor: null, items: [neighbor, user] };
    const latest = new DirectorHistory({ pages: [first], pageParams: [null] });
    const whole = new DirectorHistory({ pages: [first, last], pageParams: [null, "older"] });
    expect(latest.hasNextPage).toBe(true);
    expect(whole.hasNextPage).toBe(false);
    const partial = advance(startDirectorTurn(start), pages(latest.messages, latest.hasNextPage));
    expect(partial.view.reply).toBeNull();
    expect(partial.unresolved).toEqual(reply);
    const full = advance(partial, pages(whole.messages, whole.hasNextPage));
    expect(full.status).toBe("succeeded");
    expect(full.view).toMatchObject({ user, reply });
    expect(full.unresolved).toBeNull();
    expect(partial.unresolved).toEqual(reply);
  });

  it("两轮消息、旧空快照、重试、未知和同步响应的 7! 种先后次序产生同一结果", () => {
    const otherReply = {
      ...reply,
      id: id(4),
      sequence: 78,
      task_id: neighbor.task_id,
      reply_to_message_id: neighbor.id
    };
    const events = [
      pages([reply, neighbor]),
      pages([user, otherReply]),
      pages([], false),
      pages([otherReply, reply, neighbor, user], false),
      sync,
      { type: "retryable", removeOptimistic: true },
      { type: "outcome_unknown" }
    ] as const;
    let checked = 0;
    function visit(
      state: ReturnType<typeof startDirectorTurn>,
      remaining: readonly (typeof events)[number][],
      confirmations: number
    ): void {
      if (!remaining.length) {
        expect(state.view).toEqual({ kind: "paired", user, reply });
        expect(state.history.messages).toEqual([user, neighbor, reply, otherReply]);
        expect(state.status).toBe("succeeded");
        expect(confirmations).toBe(1);
        checked++;
        return;
      }
      for (const event of remaining) {
        const next = reduceDirectorTurn(state, event);
        const confirmed = next.effects.filter((effect) => effect.type === "pair_confirmed").length;
        visit(
          next.state,
          remaining.filter((entry) => entry !== event),
          confirmations + confirmed
        );
      }
    }
    visit(startDirectorTurn(start), events, 0);
    expect(checked).toBe(5040);
  });

  it("完整 GET 只为它实际包含的缺失目标提供证据", () => {
    const partial = advance(startDirectorTurn(start), pages([reply]));
    const olderEmpty = advance(partial, pages([], false));
    expect(olderEmpty.unresolved).toEqual(reply);
    const exhausted = pages([reply], false);
    const damaged = advance(olderEmpty, exhausted);
    expect(damaged.status).toBe("conflict");
    expect(damaged.conflict).toMatchObject({ event: exhausted });
    expect(damaged.view.reply).toBeNull();
  });

  it("单独的权威 user 替换 optimistic；过期 GET 无法抹除 task 或合成回复", () => {
    const staged = advance(startDirectorTurn(start), pages([user]));
    expect(staged.status).toBe("pending_reply");
    expect(staged.view).toMatchObject({ user, reply: null });
    const stale = advance(staged, pages([]));
    expect(stale.view).toMatchObject({ user, reply: null });
    expect(stale.intent).toMatchObject({ key, body });
    expect(advance(stale, sync).status).toBe("succeeded");
  });

  it.each(["sync 先确认", "GET 先确认"])(
    "%s 时只发布一次 pair_confirmed；随后首次冲突只报告一次",
    (order) => {
      const partial = reduceDirectorTurn(startDirectorTurn(start), pages([user]));
      expect(partial.effects).toEqual([]);
      const both = pages([user, reply], false);
      const [first, second] = order === "sync 先确认" ? ([sync, both] as const) : ([both, sync] as const);
      const confirmed = reduceDirectorTurn(partial.state, first);
      expect(confirmed.effects.map((effect) => effect.type)).toEqual(["pair_confirmed"]);
      const repeated = reduceDirectorTurn(confirmed.state, second);
      expect(repeated.effects).toEqual([]);
      expect(repeated.state.view).toBe(confirmed.state.view);
      const corrupt = pages([{ ...reply, content: "另一个版本的回复" }]);
      const failed = reduceDirectorTurn(repeated.state, corrupt);
      expect(failed.effects.map((effect) => effect.type)).toEqual(["report_conflict"]);
      expect(reduceDirectorTurn(failed.state, corrupt).effects).toEqual([]);
      expect(reduceDirectorTurn(failed.state, sync).effects).toEqual([]);
    }
  );
});

describe("Director turn 冲突证据", () => {
  it("从 #217 的真实投影异常接收同 ID 两份原文，保留此前已确认的消息对", () => {
    const accepted = advance(startDirectorTurn(start), sync);
    const incoming = { ...reply, content: "另一份自称具有同一 ID 的权威回复" };
    const rejected = [reply, incoming, user];
    const invalidPage = { cursor: null, next_cursor: null, items: rejected };
    let error: DirectorHistoryIntegrityError | undefined;
    try {
      new DirectorHistory({ pages: [invalidPage], pageParams: [null] });
    } catch (cause) {
      if (!(cause instanceof DirectorHistoryIntegrityError)) throw cause;
      error = cause;
    }
    expect(error?.reason).toBe("conflicting_message");
    const snapshot = error?.snapshot;
    if (!snapshot) throw new Error("已验证的分页链在投影失败后应保留权威行");
    const expected = structuredClone(rejected);
    incoming.content = "调用方后来更改的内容";
    rejected.reverse();
    expect(snapshot).toEqual({ messages: expected, hasNextPage: false, includesWorkspace: false });
    expect(Object.isFrozen(snapshot.messages)).toBe(true);
    expect(snapshot.messages.every(Object.isFrozen)).toBe(true);
    expect(JSON.stringify(error)).not.toContain(user.content);
    const event = { type: "authoritative_pages_merged", ...snapshot } as const;
    const damaged = reduceDirectorTurn(accepted, event);
    expect(damaged.state.status).toBe("conflict");
    expect(damaged.state.view).toEqual({ kind: "paired", user, reply });
    expect(damaged.state.conflict).toMatchObject({ event: { ...event, messages: expected } });
    expect(damaged.effects.map((effect) => effect.type)).toEqual(["report_conflict"]);
  });

  it("断裂的页游标不能把消息作为完整 GET 证据交给对账", () => {
    const page = { cursor: "from-another-request", next_cursor: null, items: [user, reply] };
    try {
      new DirectorHistory({ pages: [page], pageParams: [null] });
    } catch (error) {
      if (!(error instanceof DirectorHistoryIntegrityError)) throw error;
      expect(error.reason).toBe("invalid_page_chain");
      expect(error.snapshot).toBeUndefined();
      return;
    }
    throw new Error("断裂分页链应先被拒绝");
  });

  it.each([
    { label: "同 ID 用户异文", incoming: { ...user, content: "别的正文" } },
    { label: "同 ID 信封 sequence 变化", incoming: { ...user, sequence: 72 } },
    { label: "同 ID 信封 created_at 变化", incoming: { ...user, created_at: reply.created_at } },
    { label: "同 ID 信封 task 变化", incoming: { ...user, task_id: neighbor.task_id } },
    { label: "同 ID 信封把回复改指他人", incoming: { ...reply, reply_to_message_id: neighbor.id } },
    { label: "另一回复争用同一用户", incoming: { ...reply, id: id(4) } }
  ])("$label 时保留原 pair 与新证据，即使随后完整 GET/replay 也不解冻", ({ incoming }) => {
    const original = advance(startDirectorTurn(start), sync);
    const event = pages([incoming]);
    const damaged = advance(original, event);
    expect(damaged.status).toBe("conflict");
    expect(damaged.conflict).toMatchObject({ event });
    expect(damaged.view).toMatchObject({ user, reply });
    expect(original.status).toBe("succeeded");
    expect(original.history.messages).toEqual([user, reply]);
    const afterRetry = advance(advance(damaged, pages([user, reply], false)), sync);
    expect(afterRetry).toEqual(damaged);
  });

  it.each([
    { label: "同 client ID 异文", incoming: { ...user, content: "同 ID 的不同正文" } },
    {
      label: "wire 合法的 Director 行占据 optimistic user ID",
      incoming: { ...reply, id: user.id, reply_to_message_id: neighbor.id, task_id: neighbor.task_id }
    }
  ])("$label 在第一条权威行到达时就冻结意图和失败证据", ({ incoming }) => {
    const event = pages([incoming]);
    const damaged = advance(startDirectorTurn(start), event);
    expect(damaged.status).toBe("conflict");
    expect(damaged.intent).toMatchObject({ key, body });
    expect(damaged.conflict).toMatchObject({ event });
    expect(damaged.view.reply).toBeNull();
  });

  it("成功响应内部完全自洽，但来自另一轮发送时仍冻结为冲突", () => {
    const other = DirectorMessageCreateResponseSchema.parse({
      ...response,
      user_message: neighbor,
      assistant_message: { ...reply, reply_to_message_id: neighbor.id, task_id: neighbor.task_id },
      task_id: neighbor.task_id
    });
    const event = { type: "sync_response", response: other } as const;
    const damaged = advance(startDirectorTurn(start), event);
    expect(damaged.status).toBe("conflict");
    expect(damaged.intent.body).toEqual(body);
    expect(damaged.conflict).toMatchObject({ event });
    expect(damaged.view.reply).toBeNull();
  });

  it.each([
    { ...response, task_id: neighbor.task_id },
    { ...response, assistant_message: { ...reply, reply_to_message_id: neighbor.id } },
    { ...response, assistant_message: { ...reply, sequence: user.sequence } }
  ])("sync 响应的跨行关联失效时保留原证据", (inconsistent) => {
    const event = { type: "sync_response", response: inconsistent } as const;
    const damaged = advance(startDirectorTurn(start), event);
    expect(damaged.status).toBe("conflict");
    expect(damaged.conflict).toMatchObject({ event });
    expect(damaged.history.messages).toEqual([]);
    expect(damaged.view.reply).toBeNull();
  });

  it("冻结冲突证据后，调用者改写输入行无法改变其原始值", () => {
    const incoming = { ...user, content: "第一份冲突证据" };
    const event = pages([incoming]);
    const damaged = advance(startDirectorTurn(start), event);
    const expected = structuredClone(event);
    incoming.content = "调用者改写的值";
    expect(damaged.conflict).toMatchObject({ event: expected });
  });

  it.each(["user_message", "assistant_message", "task_id", "mode"] as const)(
    "同步响应缺 %s 时不能确认，完整 GET 或同 key 的完整响应能各自恢复且只确认一次",
    (field) => {
      const partial = Object.fromEntries(Object.entries(response).filter(([key]) => key !== field));
      const event = { type: "sync_response", response: partial } as const;
      const before = reduceDirectorTurn(startDirectorTurn(start), event);
      expect(before.effects.map((effect) => effect.type)).toEqual(["reconcile_invalid_response"]);
      expect(before.state.history.messages).toEqual([]);
      expect(before.state.invalidResponse?.event).toStrictEqual(event);
      expect(reduceDirectorTurn(before.state, event).effects).toEqual([]);
      const complete = pages([reply, user], false);
      for (const [first, replay] of [
        [complete, sync],
        [sync, complete]
      ] as const) {
        const recovered = reduceDirectorTurn(before.state, first);
        expect(recovered.state.status).toBe("succeeded");
        expect(recovered.state.view).toEqual({ kind: "paired", user, reply });
        expect(recovered.state.invalidResponse).toBe(before.state.invalidResponse);
        expect(recovered.effects.map((effect) => effect.type)).toEqual(["pair_confirmed"]);
        expect(reduceDirectorTurn(recovered.state, replay).effects).toEqual([]);
      }
    }
  );

  it("stream 响应即使含完整消息也需等权威 GET 才能确认", () => {
    const damaged = reduceDirectorTurn(startDirectorTurn(start), {
      type: "sync_response",
      response: { ...response, mode: "stream" }
    });
    expect(damaged.effects.map((effect) => effect.type)).not.toContain("pair_confirmed");
    expect(damaged.state.history.messages).toEqual([]);
    const recovered = reduceDirectorTurn(damaged.state, pages([reply, user], false));
    expect(recovered.state.status).toBe("succeeded");
    expect(recovered.effects.map((effect) => effect.type)).toEqual(["pair_confirmed"]);
  });

  it("完整 sync 或 GET 已确认后，迟到的半响应只留下诊断，后续回放不二次确认", () => {
    const half = { mode: "sync", task_id: user.task_id, user_message: user };
    const partial = { type: "sync_response", response: half } as const;
    const complete = pages([reply, user], false);
    for (const first of [sync, complete]) {
      const done = advance(startDirectorTurn(start), first);
      const late = reduceDirectorTurn(done, partial);
      expect(late.state.status).toBe("succeeded");
      expect(late.state.invalidResponse?.event).toStrictEqual(partial);
      expect(late.state.view).toEqual({ kind: "paired", user, reply });
      expect(late.effects.map((effect) => effect.type)).not.toContain("pair_confirmed");
      expect(reduceDirectorTurn(late.state, sync).effects).toEqual([]);
    }
  });

  it("半响应中已出现的任务矛盾不会被缺失的回复掩盖", () => {
    const partial = { mode: "sync", task_id: neighbor.task_id, user_message: user };
    const event = { type: "sync_response", response: partial } as const;
    const damaged = reduceDirectorTurn(startDirectorTurn(start), event);
    expect(damaged.state.status).toBe("conflict");
    expect(damaged.state.conflict?.event).toStrictEqual(event);
    const next = reduceDirectorTurn(damaged.state, pages([user, reply], false));
    expect(next.state.status).toBe("conflict");
    expect(next.effects).toEqual([]);
  });

  it.each([
    {
      user_message: DirectorAssistantMessageResourceSchema.parse({
        ...reply,
        id: user.id,
        reply_to_message_id: neighbor.id,
        task_id: neighbor.task_id
      })
    },
    { assistant_message: neighbor }
  ])("半响应的消息行本身合法但明确违反响应位置的角色约束时永久保留矛盾", (part) => {
    const event = { type: "sync_response", response: { mode: "sync", ...part } } as const;
    const bad = reduceDirectorTurn(startDirectorTurn(start), event);
    expect(bad.state.status).toBe("conflict");
    expect(bad.state.conflict?.event).toStrictEqual(event);
    expect(bad.effects.map((effect) => effect.type)).toEqual(["report_conflict"]);
    expect(advance(bad.state, pages([user, reply], false))).toBe(bad.state);
  });

  it.each(["user_message", "assistant_message"] as const)(
    "半响应仅保留 %s 时，该行已给出的任务不能被另一任务的完整 GET 替代",
    (kept) => {
      const partial = { mode: "sync", [kept]: response[kept] };
      const event = { type: "sync_response", response: partial } as const;
      const otherTask = pages(
        [
          { ...user, task_id: neighbor.task_id },
          { ...reply, task_id: neighbor.task_id }
        ],
        false
      );
      for (const [first, second] of [
        [event, otherTask],
        [otherTask, event]
      ] as const) {
        const reduced = reduceDirectorTurn(advance(startDirectorTurn(start), first), second);
        expect(reduced.state.status).toBe("conflict");
        expect(reduced.effects.map((effect) => effect.type)).toEqual(["report_conflict"]);
        expect(advance(reduced.state, sync).status).toBe("conflict");
      }
    }
  );

  it("坏响应按原样留证，即使原对象被改写，也仍能由完整 GET 恢复", () => {
    const partial = { mode: "sync", task_id: user.task_id, user_message: { ...user } };
    const event = { type: "sync_response", response: partial } as const;
    const damaged = advance(startDirectorTurn(start), event);
    const expected = structuredClone(event);
    partial.user_message.content = "调用方后来改写的正文";
    expect(damaged.invalidResponse?.event).toStrictEqual(expected);
    const repaired = advance(damaged, pages([user, reply], false));
    expect(repaired.status).toBe("succeeded");
    expect(repaired.invalidResponse?.event).toStrictEqual(expected);
  });

  it.each([
    { ...start, key: parseIdempotencyKey(`director.message.create:${id(101)}`) },
    { ...start, body: { ...body, content: "相同身份换了一份请求正文" } }
  ])("同一 client ID 重新开始时保留被冻结的请求信封", (changed) => {
    const before = startDirectorTurn(start);
    const damaged = advance(before, changed);
    expect(damaged.status).toBe("conflict");
    expect(damaged.intent).toMatchObject({ key, body });
    expect(damaged.conflict).toMatchObject({ event: changed });
  });
});

describe("Director turn 配对的变形关系与本地状态", () => {
  it.each(["先拒绝", "先读 user", "先读 pair"] as const)(
    "独立 key 的发送被拒绝时保留旧任务的权威消息和当前 key 的错误（%s）",
    (order) => {
      const rejected = { type: "failed_final", reason: "director.message_id_conflict" } as const;
      const newKey = parseIdempotencyKey(`director.message.create:${id(101)}`);
      const initial = startDirectorTurn({ ...start, key: newKey });
      const history = pages([reply, user], false);
      const before =
        order === "先拒绝" ? initial : advance(initial, order === "先读 user" ? pages([user]) : history);
      const failed = reduceDirectorTurn(before, rejected);
      const checked = reduceDirectorTurn(failed.state, history);
      expect(checked.state.status).toBe("failed_final");
      expect(checked.state.settlement).toEqual(rejected);
      expect(checked.state.intent.key).toBe(newKey);
      expect(checked.state.history.messages).toEqual([user, reply]);
      expect(checked.state.view).toEqual({ kind: "paired", user, reply });
      expect([...failed.effects, ...checked.effects].map((effect) => effect.type)).not.toContain(
        "pair_confirmed"
      );
      for (const event of [history, { type: "reconciliation_resumed" }, { type: "retryable" }] as const) {
        const late = reduceDirectorTurn(checked.state, event);
        expect(late.state.status).toBe("failed_final");
        expect(late.effects).toEqual([]);
      }
    }
  );

  it("完整 sync 重放已有 GET 行仍能确认当前 key，迟到的本地状态不会抹去该证明", () => {
    const fromHistory = reduceDirectorTurn(startDirectorTurn(start), pages([user, reply], false));
    expect(fromHistory.state.settlement).toBeNull();
    expect(fromHistory.effects.map((effect) => effect.type)).toEqual(["pair_confirmed"]);
    const fromRequest = reduceDirectorTurn(fromHistory.state, sync);
    expect(fromRequest.state.settlement).toEqual({ type: "sync_response", taskId: user.task_id });
    expect(fromRequest.state.view).toBe(fromHistory.state.view);
    expect(fromRequest.effects).toEqual([]);
    const late = reduceDirectorTurn(fromRequest.state, { type: "failed_final" });
    expect(late.state.status).toBe("succeeded");
    expect(late.state.settlement).toEqual(fromRequest.state.settlement);
    expect(late.effects).toEqual([]);
  });

  it("同 key 的终态拒绝回放必须保留首次错误原因，另一原因会冻结两份证据", () => {
    const rejected = { type: "failed_final", reason: "director.message_id_conflict" } as const;
    const different = { type: "failed_final", reason: "director.turn_superseded" } as const;
    const first = advance(startDirectorTurn(start), rejected);
    const replay = reduceDirectorTurn(first, { ...rejected });
    expect(replay.state).toBe(first);
    expect(replay.effects).toEqual([]);
    const damaged = reduceDirectorTurn(first, different);
    expect(damaged.state.status).toBe("conflict");
    expect(damaged.state.settlement).toEqual(rejected);
    expect(damaged.state.conflict).toMatchObject({ reason: "inconsistent_settlement", event: different });
    expect(damaged.effects.map((effect) => effect.type)).toEqual(["report_conflict"]);
  });

  it("同 key 收到严格成功和带原因拒绝时，两种到达顺序都保留相矛盾的终态", () => {
    const rejected = { type: "failed_final", reason: "director.message_id_conflict" } as const;
    for (const [first, second] of [
      [sync, rejected],
      [rejected, sync]
    ] as const) {
      const initial = advance(startDirectorTurn(start), first);
      const damaged = reduceDirectorTurn(initial, second);
      expect(damaged.state.status).toBe("conflict");
      expect(damaged.state.settlement).toBe(initial.settlement);
      expect(damaged.state.conflict).toMatchObject({ reason: "inconsistent_settlement", event: second });
      expect(damaged.effects.map((effect) => effect.type)).toEqual(["report_conflict"]);
      expect(reduceDirectorTurn(damaged.state, second).effects).toEqual([]);
    }
  });

  it("对账和共用权威索引保持纯函数边界", () => {
    for (const file of ["turn-reconciler", "message-index"]) {
      const source = readFileSync(`apps/web/src/features/director/${file}.ts`, "utf8");
      expect(source).not.toMatch(
        /from\s+["'](?:react(?:\/[^"']*)?|@tanstack\/[^"']+|(?:node:)?timers(?:\/promises)?|[^"']*\/api\/client\.ts)["']/u
      );
      expect(source).not.toMatch(/\b(?:fetch|setTimeout|setInterval|Date\.now|crypto\.randomUUID)\s*\(/u);
    }
  });

  it.each([false, true])("仅改变时间和数组排列时权威身份稳定（逆序 %s）", (reverse) => {
    const changedUser = { ...user, created_at: "2022-11-12T02:10:00Z" };
    const changedReply = { ...reply, created_at: "2033-06-11T03:20:00Z" };
    const input = [changedReply, neighbor, changedUser];
    const done = advance(startDirectorTurn(start), pages(reverse ? input.reverse() : input));
    expect(done.status).toBe("succeeded");
    expect(done.view).toMatchObject({ user: changedUser, reply: changedReply });
  });

  it.each([
    { label: "同 target 改 task", changed: { ...reply, task_id: neighbor.task_id } },
    { label: "同 task 改 target", changed: { ...reply, reply_to_message_id: id(7) } },
    { label: "回复 sequence 早于 target", changed: { ...reply, sequence: user.sequence - 1 } },
    { label: "回复 sequence 等于 target", changed: { ...reply, sequence: user.sequence } }
  ])("改动身份或提交顺序即破坏配对：$label", ({ changed }) => {
    for (const rows of [
      [changed, user],
      [user, changed]
    ]) {
      const damaged = advance(startDirectorTurn(start), pages(rows));
      expect(damaged.status).toBe("conflict");
      expect(damaged.view.reply).toBeNull();
    }
  });

  it.each(["processing", "retryable", "outcome_unknown", "failed_final"] as const)(
    "%s 保留同一意图，迟到的状态消息无法撤销已证实的 pair",
    (type) => {
      const before = startDirectorTurn(start);
      const marked = advance(before, { type });
      expect(marked.status).toBe(type);
      expect(marked.intent).toMatchObject({ key, body });
      if (type === "failed_final") expect(marked.view).toMatchObject({ kind: "absent", user: null });
      const done = advance(before, sync);
      const late = advance(done, { type });
      expect(late.status).toBe("succeeded");
      expect(late.view).toMatchObject({ kind: "paired", user, reply });
    }
  );

  it.each(["processing", "retryable", "failed_final", "outcome_unknown"] as const)(
    "请求标记为 %s 与确认 user 的两个次序都展示 pending_reply",
    (type) => {
      const initial = startDirectorTurn(start);
      const get = pages([user]);
      for (const state of [
        advance(advance(initial, { type }), get),
        advance(advance(initial, get), { type })
      ]) {
        expect(state.view).toMatchObject({ kind: "pending_reply", user, reply: null });
        expect(state.status).toBe(type);
      }
    }
  );

  it("未知窗口耗尽后锁定本地状态，显式继续对账复用原身份并接受后续权威结果", () => {
    const pending = advance(startDirectorTurn(start), pages([user]));
    const unknown = advance(pending, { type: "outcome_unknown" });
    for (const type of ["processing", "retryable"] as const) {
      const late = reduceDirectorTurn(unknown, { type });
      expect(late.state.status).toBe("outcome_unknown");
      expect(late.state.view).toMatchObject({ kind: "pending_reply", user, reply: null });
      expect(late.effects).toEqual([]);
    }
    const resumed = reduceDirectorTurn(unknown, { type: "reconciliation_resumed" });
    expect(resumed.state.status).not.toBe("outcome_unknown");
    expect(resumed.effects).toEqual([]);
    expect(resumed.state.intent).toBe(unknown.intent);
    expect(resumed.state.view).toMatchObject({ kind: "pending_reply", user, reply: null });
    for (const state of [unknown, resumed.state]) {
      const confirmed = reduceDirectorTurn(state, sync);
      expect(confirmed.state.status).toBe("succeeded");
      expect(confirmed.state.view).toMatchObject({ kind: "paired", user, reply });
      expect(confirmed.effects.map((effect) => effect.type)).toEqual(["pair_confirmed"]);
      const final = advance(state, { type: "failed_final" });
      expect(final.status).toBe("failed_final");
      expect(final.view).toMatchObject({ kind: "pending_reply", user, reply: null });
    }
  });

  it("对账窗口耗尽后迟到的半响应只留诊断，由用户显式继续对账后恢复", () => {
    const unknown = advance(startDirectorTurn(start), { type: "outcome_unknown" });
    const partial = { type: "sync_response", response: { mode: "sync", user_message: user } } as const;
    const late = reduceDirectorTurn(unknown, partial);
    expect(late.state.status).toBe("outcome_unknown");
    expect(late.state.invalidResponse?.event).toStrictEqual(partial);
    expect(late.effects).toEqual([]);
    const resumed = advance(late.state, { type: "reconciliation_resumed" });
    expect(resumed.intent).toBe(unknown.intent);
    const done = reduceDirectorTurn(resumed, pages([user, reply], false));
    expect(done.state.status).toBe("succeeded");
    expect(done.effects.map((effect) => effect.type)).toEqual(["pair_confirmed"]);
  });

  it("可撤下尚未落库的 optimistic，权威 user 即使失败也保留", () => {
    const before = startDirectorTurn(start);
    const removed = advance(before, { type: "retryable", removeOptimistic: true });
    expect(removed.view.user).toBeNull();
    expect(removed.intent).toMatchObject({ key, body });
    const known = advance(removed, pages([user]));
    for (const state of [
      advance(known, { type: "failed_final" }),
      advance(known, { type: "retryable", removeOptimistic: true })
    ]) {
      expect(state.view).toMatchObject({ user, reply: null });
      expect(state.intent.body).toEqual(body);
    }
  });
});
