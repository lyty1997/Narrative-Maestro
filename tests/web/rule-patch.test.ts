// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Rule PATCH 完整字段、版本冲突与未知结果对账。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuleResource } from "@narrative-maestro/shared";

import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import { ApiError } from "../../apps/web/src/api/client.ts";
import { qk } from "../../apps/web/src/api/query-keys.ts";
import { createRuleListInfiniteQueryOptions } from "../../apps/web/src/api/query-options.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { fetchRuleListPage } from "../../apps/web/src/features/rules/api.ts";
import { submitRulePatch } from "../../apps/web/src/features/rules/patch-api.ts";
import {
  createRulePatchController,
  type RulePatchController,
  type RulePatchDependencies
} from "../../apps/web/src/features/rules/patch-controller.ts";
import {
  rulePatchBodyFromForm,
  rulePatchFormFromRule,
  snapshotRule
} from "../../apps/web/src/features/rules/patch-draft.ts";
import { planSummary, planText } from "../../apps/web/src/features/rules/plan-text.ts";
import { RulePatchFormView } from "../../apps/web/src/features/rules/patch-form.tsx";

const PROJECT = "018f0000-0000-7000-8000-000000000b01";
const OTHER = "018f0000-0000-7000-8000-000000000b02";
const VOLUME = "018f0000-0000-7000-8000-000000000b03";
const RULE = "018f0000-0000-7000-8000-000000000b04";
const INTENT = "018f0000-0000-7000-8000-000000000b05";
const TRACE = "018f0000-0000-7000-8000-000000000b06";
const REQUEST = "018f0000-0000-7000-8000-000000000b07";
const clients = new Set<ReturnType<typeof createAppQueryClient>>();
const controllers = new Set<RulePatchController>();
function resource(): RuleResource {
  return {
    id: RULE,
    project_id: PROJECT,
    volume_id: VOLUME,
    chapter_number: 2,
    detailed_outline: "原细纲",
    writing_constraints: { pov: "first", nested: { limit: 3 } },
    hook_design: {
      ending_hook: "旧钩子",
      author_intents: [{ id: INTENT, kind: "suspense", summary: "保留悬念" }]
    },
    revision: 1
  };
}
function appClient() {
  const client = createAppQueryClient("browser");
  clients.add(client);
  return client;
}
function controller(client: ReturnType<typeof createAppQueryClient>, deps: RulePatchDependencies = {}) {
  const owner = createRulePatchController(PROJECT, resource(), client, {
    createTraceId: () => TRACE,
    ...deps
  });
  controllers.add(owner);
  return owner;
}
function envelope(data: unknown, page?: unknown): Response {
  return new Response(
    JSON.stringify({
      data,
      ...(page === undefined ? {} : { page }),
      meta: { request_id: REQUEST, trace_id: TRACE }
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}
function revisionConflict(current: unknown): ApiError {
  return new ApiError({
    errorCode: "rule.revision_conflict",
    params: { rule_id: RULE },
    httpStatus: 409,
    requestId: REQUEST,
    traceId: TRACE,
    current
  });
}
beforeEach(() => {
  window.localStorage.clear();
  Object.defineProperty(window.navigator, "locks", {
    configurable: true,
    value: {
      request: (_name: string, _options: LockOptions, operation: () => Promise<unknown>): Promise<unknown> =>
        operation()
    }
  });
});
afterEach(async () => {
  cleanup();
  controllers.forEach((item) => {
    item.dispose();
  });
  controllers.clear();
  clients.forEach((item) => {
    item.clear();
  });
  clients.clear();
  await disposeDefaultAuthEpochCoordinator();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("Rule PATCH", () => {
  it("写请求无响应时有界对账，迟到成功不能覆盖未知状态", async () => {
    vi.useFakeTimers();
    let resolveWrite!: (rule: RuleResource) => void;
    try {
      const write = new Promise<RuleResource>((resolve) => {
        resolveWrite = resolve;
      });
      const execute = vi.fn<NonNullable<RulePatchDependencies["execute"]>>().mockReturnValue(write);
      const readCurrent = vi.fn(() => Promise.resolve(resource()));
      const owner = controller(appClient(), { execute, readCurrent });
      owner.setForm({ ...rulePatchFormFromRule(resource()), detailed_outline: "修改" });
      const pending = owner.submit();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(owner.getSnapshot()).toMatchObject({ kind: "outcome_unknown", current: resource() });
      expect(execute.mock.calls[0]?.[3].signal?.aborted).toBe(true);
      expect(readCurrent).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledTimes(1);
      await expect(pending).resolves.toBeUndefined();
      resolveWrite({ ...resource(), detailed_outline: "修改", revision: 2 });
      await Promise.resolve();
      expect(owner.getSnapshot().kind).toBe("outcome_unknown");
    } finally {
      vi.useRealTimers();
    }
  });

  it("真实 HTTP 调用在超时后对账，迟到的 CSRF 拒绝不能触发透明重放", async () => {
    vi.useFakeTimers();
    let finishPatch!: (response: Response) => void;
    let finishRead!: (response: Response) => void;
    try {
      const patchResponse = new Promise<Response>((resolve) => {
        finishPatch = resolve;
      });
      const readResponse = new Promise<Response>((resolve) => {
        finishRead = resolve;
      });
      const fetchMock = vi.fn((input: string, init?: RequestInit): Promise<Response> => {
        if (input === "/api/auth/csrf") return Promise.resolve(envelope({ csrf_token: "csrf-test" }));
        if (init?.method === "PATCH") return patchResponse;
        return readResponse;
      });
      vi.stubGlobal("fetch", fetchMock);
      const owner = controller(appClient());
      owner.setForm({ ...rulePatchFormFromRule(resource()), detailed_outline: "修改" });
      const pending = owner.submit();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(owner.getSnapshot().kind).toBe("reconciling");
      const patchSignal = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH")?.[1]?.signal;
      expect(patchSignal?.aborted).toBe(true);
      finishPatch(
        new Response(
          JSON.stringify({
            error_code: "auth.csrf_invalid",
            params: {},
            request_id: REQUEST,
            trace_id: TRACE
          }),
          { status: 403, headers: { "content-type": "application/json" } }
        )
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);
      expect(fetchMock.mock.calls.filter(([input]) => input === "/api/auth/csrf")).toHaveLength(1);
      finishRead(envelope([resource()], { cursor: null, next_cursor: null, limit: 20, has_more: false }));
      await vi.advanceTimersByTimeAsync(0);
      await expect(pending).resolves.toBeUndefined();
      expect(owner.getSnapshot()).toMatchObject({ kind: "outcome_unknown", current: resource() });
    } finally {
      vi.useRealTimers();
    }
  });

  it("离线时销毁控制器会取消已暂停的PATCH 对账查询", async () => {
    const client = appClient();
    const key = qk.rules(PROJECT, { chapter_number: 2, volume_id: VOLUME });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const owner = controller(client, { execute: () => Promise.reject(new TypeError("响应丢失")) });
    owner.setForm({ ...rulePatchFormFromRule(resource()), detailed_outline: "修改" });
    onlineManager.setOnline(false);
    try {
      const pending = owner.submit();
      await vi.waitFor(() => {
        expect(client.getQueryState(key)?.fetchStatus).toBe("paused");
      });
      owner.dispose();
      await pending;
      expect(client.getQueryState(key)?.fetchStatus).toBe("idle");
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      owner.dispose();
      onlineManager.setOnline(true);
    }
  });

  it("按 dirty 生成 revision 或完整字段，保留其它 hook 和作者意图", () => {
    const base = snapshotRule(resource());
    const original = rulePatchFormFromRule(base);
    expect(rulePatchBodyFromForm(base, original, original)).toEqual({ revision: 1 });
    const changed = {
      ...original,
      hook_design: JSON.stringify({ ...base.hook_design, ending_hook: "新钩子" })
    };
    const body = rulePatchBodyFromForm(base, original, changed);
    expect(body).toEqual({ revision: 1, hook_design: { ...base.hook_design, ending_hook: "新钩子" } });
    expect(body.hook_design?.["author_intents"]).toEqual(base.hook_design["author_intents"]);
    expect(Object.isFrozen(body.hook_design)).toBe(true);
  });

  it("粘贴整段钩子仅保留遗漏的作者意图，显式空数组仍可清空", () => {
    const base = snapshotRule(resource());
    const original = rulePatchFormFromRule(base);
    const replace = (hook_design: string) =>
      rulePatchBodyFromForm(base, original, { ...original, hook_design }).hook_design;
    expect(replace('{"ending":"新钩子"}')).toEqual({
      ending: "新钩子",
      author_intents: base.hook_design["author_intents"]
    });
    expect(replace('{"author_intents":[]}')).toEqual({ author_intents: [] });
    // JSON 单独未超限，但完整替换目标加回历史意图后超出 16 KiB。
    expect(() => replace(JSON.stringify({ ending: "x".repeat(16 * 1024 - 30) }))).toThrow(
      "请检查本章细纲、结尾安排和创作意图"
    );
  });

  it("细纲、完整写作约束与钩子组合变更不引入其他可写字段", () => {
    const base = snapshotRule(resource());
    const original = rulePatchFormFromRule(base);
    const constraints = { ...base.writing_constraints, pov: "third" };
    const hook = { ...base.hook_design, ending_hook: "新结尾" };
    const body = rulePatchBodyFromForm(base, original, {
      detailed_outline: "新细纲",
      writing_constraints: JSON.stringify(constraints),
      hook_design: JSON.stringify(hook)
    });
    expect(body).toEqual({
      revision: 1,
      detailed_outline: "新细纲",
      writing_constraints: constraints,
      hook_design: hook
    });
    expect(body.hook_design?.["author_intents"]).toEqual(base.hook_design["author_intents"]);
    expect(body.writing_constraints?.["nested"]).toEqual({ limit: 3 });
  });

  it("安排用文字往返，保留旧结尾字段、嵌套设置和创作意图原文", () => {
    const rule = resource();
    const intents = [{ id: INTENT, kind: "suspense", summary: "  信里的谜语  " }];
    rule.hook_design = { ending_hook: "旧结尾", author_intents: intents };
    const original = rulePatchFormFromRule(rule);
    const { note, ending } = planText(original);
    expect(ending?.value).toBe("旧结尾");
    const updated = {
      ...original,
      writing_constraints: note?.replace("第一人称\n 只写眼前所见。") ?? "",
      hook_design: ending?.replace("留下一封信。") ?? ""
    };
    const displayed = planSummary(updated);
    expect(displayed).toContain("创作意图：  信里的谜语  ");
    expect(displayed).toContain("叙事视点：第一人称");
    expect(displayed).not.toMatch(/author_intents|ending_hook|nested|JSON/u);
    expect(rulePatchBodyFromForm(rule, original, updated)).toEqual({
      revision: rule.revision,
      writing_constraints: { ...rule.writing_constraints, author_note: "第一人称\n 只写眼前所见。" },
      hook_design: { ending_hook: "留下一封信。", author_intents: intents }
    });
    const fields = planText(updated);
    expect(
      rulePatchBodyFromForm(rule, original, {
        ...updated,
        writing_constraints: fields.note?.replace("") ?? "",
        hook_design: fields.ending?.replace("") ?? ""
      })
    ).toEqual({ revision: rule.revision, hook_design: { author_intents: intents } });
  });

  it("无法确定旧字段含义时只读，编辑细纲不动旧值", () => {
    const rule = resource();
    rule.writing_constraints = { author_note: { hidden: "特殊格式" } };
    rule.hook_design = { ending: "结尾甲", ending_hook: "结尾乙" };
    const original = rulePatchFormFromRule(rule);
    const fields = planText(original);
    expect(fields.note).toBeNull();
    expect(fields.ending).toBeNull();
    const displayed = planSummary(original);
    expect(displayed).toContain("结尾甲");
    expect(displayed).toContain("结尾乙");
    expect(displayed).not.toMatch(/author_note|hidden|ending_hook/u);
    expect(rulePatchBodyFromForm(rule, original, { ...original, detailed_outline: "路上" })).toEqual({
      revision: rule.revision,
      detailed_outline: "路上"
    });
  });

  it("只编辑其他钩子时原样保留历史意图摘要中的前后空白", () => {
    const legacy = resource();
    legacy.hook_design = {
      ...legacy.hook_design,
      author_intents: [{ id: INTENT, kind: "suspense", summary: "  保留悬念  " }]
    };
    const base = snapshotRule(legacy);
    const original = rulePatchFormFromRule(base);
    const body = rulePatchBodyFromForm(base, original, {
      ...original,
      hook_design: JSON.stringify({ ending_hook: "新的结尾" })
    });
    expect(body.hook_design?.["author_intents"]).toEqual(base.hook_design["author_intents"]);
  });

  it("typed PATCH 不发送 key、项目或章节到 body", async () => {
    const calls: { input: string; init?: RequestInit }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string, init?: RequestInit) => {
        calls.push({ input, ...(init === undefined ? {} : { init }) });
        return Promise.resolve(
          input === "/api/auth/csrf" ? envelope({ csrf_token: "csrf-test" }) : envelope(resource())
        );
      })
    );
    const result = await submitRulePatch(PROJECT, RULE, { revision: 1 }, { traceId: TRACE }, () => undefined);
    expect(result).toEqual(resource());
    const write = calls.find((call) => call.input.endsWith(`/rules/${RULE}`));
    expect(write?.init?.method).toBe("PATCH");
    expect(write?.init?.body).toBe('{"revision":1}');
    expect(new Headers(write?.init?.headers).has("Idempotency-Key")).toBe(false);
    expect(new Headers(write?.init?.headers).get("X-Trace-Id")).toBe(TRACE);
  });

  it.each(["[]", "null", "{", '{"author_intents":[{"kind":"unknown"}]}'])(
    "非法 JSON 或 intent %s 零 PATCH",
    async (hook) => {
      const execute = vi.fn<NonNullable<RulePatchDependencies["execute"]>>();
      const owner = controller(appClient(), { execute });
      const state = owner.getSnapshot();
      if (state.kind !== "editing") throw new Error("缺少编辑态");
      owner.setForm({ ...state.form, hook_design: hook });
      await owner.submit();
      expect(execute).not.toHaveBeenCalled();
      const next = owner.getSnapshot();
      expect(next.kind === "editing" && next.error instanceof Error).toBe(true);
    }
  );

  it.each(["writing_constraints", "hook_design"] as const)(
    "拒绝 %s 嵌套的不安全整数，允许字符串编号",
    async (field) => {
      const execute = vi.fn<NonNullable<RulePatchDependencies["execute"]>>();
      const owner = controller(appClient(), { execute });
      const state = owner.getSnapshot();
      if (state.kind !== "editing") throw new Error("缺少编辑态");
      owner.setForm({ ...state.form, [field]: '{"refs":[9007199254740993]}' });
      await owner.submit();
      expect(execute).not.toHaveBeenCalled();
      const rejected = owner.getSnapshot();
      if (rejected.kind !== "editing" || !(rejected.error instanceof Error))
        throw new Error("未拒绝非法编号");
      expect(rejected.error.message).toContain("无法原样保存");
      const body = rulePatchBodyFromForm(state.base, state.original, {
        ...state.form,
        [field]: '{"refs":["9007199254740993",9007199254740991,1.25]}'
      });
      expect(body[field]).toMatchObject({ refs: ["9007199254740993", Number.MAX_SAFE_INTEGER, 1.25] });
    }
  );

  it("正常保存采用响应并失效本项目全部筛选，不污染其他项目", async () => {
    const client = appClient();
    const all = qk.rules(PROJECT, {});
    const filtered = qk.rules(PROJECT, { chapter_number: 2 });
    const other = qk.rules(OTHER, {});
    for (const key of [all, filtered, other]) client.setQueryData(key, { pages: [], pageParams: [] });
    const execute = vi
      .fn<NonNullable<RulePatchDependencies["execute"]>>()
      .mockResolvedValue({ ...resource(), detailed_outline: "新细纲", revision: 2 });
    const owner = controller(client, { execute });
    const state = owner.getSnapshot();
    if (state.kind !== "editing") throw new Error("缺少编辑态");
    owner.setForm({ ...state.form, detailed_outline: "新细纲" });
    await owner.submit();
    expect(execute.mock.calls[0]?.[2]).toEqual({ revision: 1, detailed_outline: "新细纲" });
    expect(owner.getSnapshot()).toMatchObject({
      kind: "succeeded",
      evidence: "response",
      rule: { revision: 2 }
    });
    expect(client.getQueryState(all)?.isInvalidated).toBe(true);
    expect(client.getQueryState(filtered)?.isInvalidated).toBe(true);
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
  });

  it("revision-only no-op 接受同 revision 的权威响应", async () => {
    const execute = vi.fn<NonNullable<RulePatchDependencies["execute"]>>().mockResolvedValue(resource());
    const owner = controller(appClient(), { execute });
    await expect(owner.submit()).resolves.toEqual(resource());
    expect(execute.mock.calls[0]?.[2]).toEqual({ revision: 1 });
    expect(owner.getSnapshot()).toMatchObject({
      kind: "succeeded",
      evidence: "response",
      rule: { revision: 1 }
    });
  });

  it.each(["matched", "diverged", "unchanged"] as const)("unknown 对账 %s 不自动重发 PATCH", async (mode) => {
    const client = appClient();
    client.setQueryData(qk.rules(PROJECT, {}), { pages: [], pageParams: [] });
    const execute = vi
      .fn<NonNullable<RulePatchDependencies["execute"]>>()
      .mockRejectedValue(new TypeError("连接中断"));
    const current =
      mode === "unchanged"
        ? resource()
        : { ...resource(), revision: 2, detailed_outline: mode === "matched" ? "目标细纲" : "别处更新" };
    const readCurrent = vi.fn<NonNullable<RulePatchDependencies["readCurrent"]>>().mockResolvedValue(current);
    const owner = controller(client, { execute, readCurrent });
    const state = owner.getSnapshot();
    if (state.kind !== "editing") throw new Error("缺少编辑态");
    owner.setForm({ ...state.form, detailed_outline: "目标细纲" });
    await owner.submit();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(readCurrent).toHaveBeenCalledTimes(1);
    if (mode === "matched") {
      expect(owner.getSnapshot()).toMatchObject({
        kind: "succeeded",
        evidence: "observed",
        rule: { revision: 2 }
      });
      expect(client.getQueryState(qk.rules(PROJECT, {}))?.isInvalidated).toBe(true);
    } else if (mode === "diverged") {
      expect(owner.getSnapshot()).toMatchObject({
        kind: "conflict",
        current: { revision: 2, detailed_outline: "别处更新" }
      });
    } else {
      expect(owner.getSnapshot()).toMatchObject({ kind: "outcome_unknown", current: { revision: 1 } });
    }
  });

  it("revision 409 冻结本次输入与 current，错误身份 fail closed", async () => {
    const good = controller(appClient(), {
      execute: () => Promise.reject(revisionConflict({ ...resource(), revision: 2 }))
    });
    const first = good.getSnapshot();
    if (first.kind !== "editing") throw new Error("缺少编辑态");
    good.setForm({ ...first.form, detailed_outline: "本地草稿" });
    await good.submit();
    expect(good.getSnapshot()).toMatchObject({
      kind: "conflict",
      attempt: { form: { detailed_outline: "本地草稿" } },
      current: { revision: 2 }
    });
    const wrong = controller(appClient(), {
      execute: () => Promise.reject(revisionConflict({ ...resource(), id: OTHER, revision: 2 }))
    });
    await wrong.submit();
    expect(wrong.getSnapshot().kind).toBe("failed_closed");
  });

  it("unknown 的精确重读携带 chapter 和 volume，不接受其他 Rule", async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        urls.push(input);
        return Promise.resolve(
          envelope([{ ...resource(), revision: 2, detailed_outline: "目标细纲" }], {
            cursor: null,
            next_cursor: null,
            limit: 20,
            has_more: false
          })
        );
      })
    );
    const owner = controller(appClient(), { execute: () => Promise.reject(new TypeError("断开")) });
    const state = owner.getSnapshot();
    if (state.kind !== "editing") throw new Error("缺少编辑态");
    owner.setForm({ ...state.form, detailed_outline: "目标细纲" });
    await owner.submit();
    expect(owner.getSnapshot()).toMatchObject({ kind: "succeeded", evidence: "observed" });
    const url = new URL(urls[0] ?? "", "https://example.invalid");
    expect(url.searchParams.get("chapter_number")).toBe("2");
    expect(url.searchParams.get("volume_id")).toBe(VOLUME);
  });

  it("精确章节读取中手动写缓存再取消不能确认 PATCH 目标已达成", async () => {
    const client = appClient();
    const key = qk.rules(PROJECT, { chapter_number: 2, volume_id: VOLUME });
    const target = { ...resource(), revision: 2, detailed_outline: "目标细纲" };
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const reply = () => envelope([target], { cursor: null, next_cursor: null, limit: 20, has_more: false });
    const read = vi
      .fn()
      .mockReturnValueOnce(pending)
      .mockImplementation(() => Promise.resolve(reply()));
    vi.stubGlobal("fetch", read);
    const execute = vi
      .fn<NonNullable<RulePatchDependencies["execute"]>>()
      .mockRejectedValue(new TypeError("断开"));
    const owner = controller(client, { execute });
    owner.setForm({ ...rulePatchFormFromRule(resource()), detailed_outline: target.detailed_outline });
    try {
      const writing = owner.submit();
      await waitFor(() => {
        expect(read).toHaveBeenCalledOnce();
      });
      const scope = { projectId: PROJECT, chapterNumber: 2, volumeId: VOLUME };
      client.setQueryData(key, {
        pages: [{ items: [target], cursor: null, next_cursor: null, scope }],
        pageParams: [null]
      });
      await client.cancelQueries({ queryKey: key, exact: true });
      await writing;
      const state = owner.getSnapshot();
      expect(state).toMatchObject({ kind: "outcome_unknown", current: null });
      if (state.kind === "outcome_unknown") expect(state.readError).toBeInstanceOf(Error);
      await owner.checkAgain();
      expect(owner.getSnapshot()).toMatchObject({ kind: "succeeded", evidence: "observed", rule: target });
      expect(execute).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      finish(reply());
    }
  });

  it("unknown 对账不受写前 GET 的迟到旧响应覆盖", async () => {
    let finishOld: ((response: Response) => void) | undefined;
    const oldResponse = new Promise<Response>((resolve) => {
      finishOld = resolve;
    });
    const page = { cursor: null, next_cursor: null, limit: 20, has_more: false };
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(oldResponse)
      .mockResolvedValueOnce(envelope([{ ...resource(), revision: 2, detailed_outline: "目标细纲" }], page));
    vi.stubGlobal("fetch", fetchMock);
    const client = appClient();
    const filters = { chapter_number: 2, volume_id: VOLUME };
    const old = client
      .infiniteQuery(createRuleListInfiniteQueryOptions(PROJECT, filters, fetchRuleListPage))
      .catch(() => undefined);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    const execute = vi
      .fn<NonNullable<RulePatchDependencies["execute"]>>()
      .mockRejectedValue(new TypeError("写入结果未知"));
    const owner = controller(client, { execute });
    const state = owner.getSnapshot();
    if (state.kind !== "editing") throw new Error("缺少编辑态");
    owner.setForm({ ...state.form, detailed_outline: "目标细纲" });
    await owner.submit();
    expect(owner.getSnapshot()).toMatchObject({ kind: "succeeded", evidence: "observed" });
    finishOld?.(envelope([resource()], page));
    await old;
    const cached = client.getQueryData<{ pages: { items: RuleResource[] }[] }>(qk.rules(PROJECT, filters));
    expect(cached?.pages[0]?.items[0]).toMatchObject({ revision: 2, detailed_outline: "目标细纲" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: "其他项目", row: { ...resource(), project_id: OTHER } },
    { label: "其他卷", row: { ...resource(), volume_id: OTHER } },
    { label: "其他章节", row: { ...resource(), chapter_number: 3 } }
  ])("真实 GET 返回$label时对账失败并锁定保存", async ({ row }) => {
    const execute = vi
      .fn<NonNullable<RulePatchDependencies["execute"]>>()
      .mockRejectedValue(new TypeError("写入结果未知"));
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(envelope([row], { cursor: null, next_cursor: null, limit: 20, has_more: false }))
      )
    );
    const owner = controller(appClient(), { execute });
    await owner.submit();
    expect(owner.getSnapshot().kind).toBe("failed_closed");
    await owner.retryAfterReview();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: "规则缺失", rows: [], cursor: null },
    {
      label: "规则结构损坏",
      rows: [{ ...resource(), hook_design: { author_intents: [{ id: INTENT, kind: "bad", summary: "x" }] } }],
      cursor: null
    },
    { label: "页游标不一致", rows: [resource()], cursor: "unexpected" },
    { label: "规则重复", rows: [resource(), resource()], cursor: null }
  ])("真实 GET $label时不得把损坏数据当成普通网络故障", async ({ rows, cursor }) => {
    const execute = vi
      .fn<NonNullable<RulePatchDependencies["execute"]>>()
      .mockRejectedValue(new TypeError("写入结果未知"));
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(envelope(rows, { cursor, next_cursor: null, limit: 20, has_more: false })))
    );
    const owner = controller(appClient(), { execute });
    await owner.submit();
    expect(owner.getSnapshot().kind).toBe("failed_closed");
    await owner.retryAfterReview();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("对账网络失败保留待确认状态，重读和明确确认前均不重发", async () => {
    const execute = vi
      .fn<NonNullable<RulePatchDependencies["execute"]>>()
      .mockRejectedValueOnce(new TypeError("写入结果未知"))
      .mockResolvedValueOnce({ ...resource(), revision: 2, detailed_outline: "目标细纲" });
    const readCurrent = vi
      .fn<NonNullable<RulePatchDependencies["readCurrent"]>>()
      .mockRejectedValueOnce(new TypeError("读取网络中断"))
      .mockResolvedValueOnce(resource());
    const owner = controller(appClient(), { execute, readCurrent });
    const state = owner.getSnapshot();
    if (state.kind !== "editing") throw new Error("缺少编辑态");
    owner.setForm({ ...state.form, detailed_outline: "目标细纲" });
    await owner.submit();
    expect(owner.getSnapshot()).toMatchObject({ kind: "outcome_unknown", current: null });
    await owner.retryAfterReview();
    expect(execute).toHaveBeenCalledTimes(1);
    await owner.checkAgain();
    expect(owner.getSnapshot()).toMatchObject({ kind: "outcome_unknown", current: { revision: 1 } });
    expect(execute).toHaveBeenCalledTimes(1);
    await owner.retryAfterReview();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(owner.getSnapshot()).toMatchObject({ kind: "succeeded", rule: { revision: 2 } });
  });

  it("代理返回非 JSON 502 时允许重读，不解锁或重发 PATCH", async () => {
    const execute = vi
      .fn<NonNullable<RulePatchDependencies["execute"]>>()
      .mockRejectedValue(new TypeError("写入结果未知"));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/html" } })
      )
      .mockResolvedValueOnce(
        envelope([resource()], { cursor: null, next_cursor: null, limit: 20, has_more: false })
      );
    vi.stubGlobal("fetch", fetchMock);
    const owner = controller(appClient(), { execute });
    await owner.submit();
    expect(owner.getSnapshot()).toMatchObject({ kind: "outcome_unknown", current: null });
    await owner.checkAgain();
    expect(owner.getSnapshot()).toMatchObject({ kind: "outcome_unknown", current: { revision: 1 } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("表单只读展示冲突前输入，未知结果需明确确认", async () => {
    const owner = controller(appClient(), {
      execute: () => Promise.reject(new TypeError("断开")),
      readCurrent: () => Promise.resolve(resource())
    });
    render(createElement(RulePatchFormView, { controller: owner }));
    fireEvent.change(screen.getByLabelText("本章细纲"), { target: { value: "新细纲" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(screen.getByText("还不能确定这次修改是否已保存。请先查看已保存的内容。")).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: "确认后再次保存" })).toBeTruthy();
  });
});

it("#440 本章安排更换控制器后同文也不借用另一章的操作，冻结时不能撤销", () => {
  const first = controller(appClient()),
    second = controller(appClient());
  const show = (c: RulePatchController, disabled = false) =>
    createElement(RulePatchFormView, { controller: c, disabled });
  const view = render(show(first));
  const body = () => screen.getByLabelText("本章细纲");
  const update = (value: string) => fireEvent.change(body(), { target: { value } });
  const undo = () => screen.getByRole("button", { name: "撤销" });
  update("另一稿");
  update("原细纲");
  view.rerender(show(first, true));
  expect(undo()).toBeDisabled();
  fireEvent.keyDown(body(), { key: "z", ctrlKey: true });
  expect(body()).toHaveValue("原细纲");
  view.rerender(show(first));
  fireEvent.click(undo());
  expect(body()).toHaveValue("另一稿");
  fireEvent.click(screen.getByRole("button", { name: "重做" }));
  expect(body()).toHaveValue("原细纲");
  view.rerender(show(second));
  expect(undo()).toBeDisabled();
  fireEvent.keyDown(body(), { key: "z", ctrlKey: true });
  expect(body()).toHaveValue("原细纲");
});
