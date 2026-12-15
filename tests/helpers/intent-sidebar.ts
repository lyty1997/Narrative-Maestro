/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在真实章节工作台连接受控的规则、关联大纲、正文与回退 HTTP。
 */

import {
  RulePatchRequestSchema,
  RuleResourceSchema,
  type ChapterResource,
  type RulePatchRequest,
  type RuleResource,
  type OutlineTreeResponse
} from "@narrative-maestro/shared";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, vi } from "vitest";
import { mountChapterWorkspace, pageReply } from "./chapter-workspace.ts";
import { editorFixture, project, entry, click, button } from "./editor-session.ts";
import { PROJECT, VOLUME, RULE, OTHER, EVENT, TASK, writerRule } from "./writer-fixture.ts";
import { writerJson } from "./writer-stream.ts";
import { api, history, revertServer } from "./revert.ts";

export const rulePath = project + "/rules?limit=20&chapter_number=4&volume_id=" + VOLUME;
export const patchPath = "/api/v1/rules/" + RULE;
export const treePath = project + "/outline";
export const title = "本章创作意图";
export const localText = "以门口的灯暗示故人归来。";
export const alternate = "另一位作者先修改的悬念。";
export const prior = { id: EVENT, kind: "suspense", summary: "  最早的灯。  " };
export const hook = { mood: "旧桥", flags: [1, true], ["__proto__"]: { note: "保留" } };
export const panel = () => within(screen.getByRole("complementary", { name: "创作意图侧栏" }));
export const summary = (n = 1) => panel().getByRole("textbox", { name: `第 ${n} 条简述` });
export const kind = (n = 1) => panel().getByRole("combobox", { name: `第 ${n} 条类型` });
export const outline = (n = 1) => panel().getByRole("combobox", { name: `第 ${n} 条关联大纲` });
export const payoff = (n = 1) => panel().getByRole("textbox", { name: `第 ${n} 条预计回收章节` });
export const fill = (node: HTMLElement, value: string) => {
  fireEvent.change(node, { target: { value } });
};
export const saveIntent = "保存意图";
export const updated = /意图已更新/u;

const root = {
  id: OTHER,
  project_id: PROJECT,
  parent_id: null,
  title: "渡口",
  order_index: 1,
  node_type: "volume",
  body: "",
  metadata: {},
  revision: 1
};
export const tree: OutlineTreeResponse = {
  project_id: PROJECT,
  nodes: [
    {
      ...root,
      children: [{ ...root, id: TASK, parent_id: OTHER, title: "灯火", node_type: "chapter", children: [] }]
    }
  ]
};
export function ruleWith(summaryText: string, revision = 8): RuleResource {
  return writerRule({
    revision,
    hook_design: { ...hook, author_intents: [{ ...prior, summary: summaryText }] }
  });
}
export function conflict(current: unknown = ruleWith(alternate)): Response {
  return Response.json(
    { error_code: "rule.revision_conflict", params: {}, request_id: OTHER, trace_id: TASK, current },
    { status: 409 }
  );
}
export async function expand(): Promise<void> {
  await click(title);
  await panel().findByRole("form", { name: "编辑本章创作意图" });
  await waitFor(() => {
    expect(panel().queryByText(/正在读取大纲/u)).toBeNull();
  });
}
export async function add(text = localText, n = 1): Promise<void> {
  await click("添加意图");
  fill(summary(n), text);
}

export function intentFixture(changes: Partial<ChapterResource> = {}) {
  const t = editorFixture(undefined, changes);
  t.f.rule = writerRule({ hook_design: hook });
  const versions = revertServer();
  const rules = vi.fn((): Response | Promise<Response> => pageReply(t.f.rule ? [t.f.rule] : []));
  const outlineRead = vi.fn((): Response | Promise<Response> => writerJson(tree));
  const patches: { body: RulePatchRequest; headers: Headers; signal: AbortSignal | null | undefined }[] = [];
  function commit(body: RulePatchRequest): Response {
    const origin = t.f.rule;
    if (body.revision !== origin?.revision) return conflict(origin);
    t.f.rule = RuleResourceSchema.parse({
      ...origin,
      ...body,
      revision: origin.revision + Number(Object.hasOwn(body, "hook_design"))
    });
    return writerJson(t.f.rule);
  }
  const patch = vi.fn((body: RulePatchRequest): Response | Promise<Response> => commit(body));
  const serve = (path: string, init: RequestInit): Response | Promise<Response> => {
    if (path === rulePath && init.method === "GET") return rules();
    if (path === treePath && init.method === "GET") return outlineRead();
    if (path === patchPath && init.method === "PATCH" && typeof init.body === "string") {
      const body = RulePatchRequestSchema.parse(JSON.parse(init.body));
      patches.push({ body, headers: new Headers(init.headers), signal: init.signal });
      return patch(body);
    }
    if (
      path.startsWith(api + "/versions/") ||
      path === api + "/revert" ||
      path.startsWith(api + "/diff?") ||
      (path === history && versions.state.versions.length > 0 && t.f.history.length === 1)
    )
      return versions.serve(path, init);
    return t.serve(path, init);
  };
  async function open(expanded = true) {
    const app = await mountChapterWorkspace(serve, true, "OUTLINE");
    await click(entry);
    if (expanded) await expand();
    else await screen.findByRole("button", { name: title });
    return app;
  }
  async function start(text = localText) {
    const app = await open();
    await add(text);
    expect(button(saveIntent)).toBeEnabled();
    return app;
  }
  return { ...t, open, start, versions, serve, rules, outlineRead, patches, patch, commit };
}
