/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证项目 API的 API 或外部适配集成边界。
 */

/**
 * A.08 业务路由契约自测（mock service，不连 PG）：用真 createApp（含 auth-boundary + CSRF +
 * domain-error-boundary + 路由 + wire mapper），通过 Hono app.request 验证 envelope / 幂等头 / 错误翻译 /
 * 空 PATCH 短路 / CSRF 守护 / domain↔wire 映射。service 用假实现，按用例注入返回或抛错。
 */
import { describe, expect, it, vi } from "vitest";

import {
  buildOutlineTree,
  ConflictDomainError,
  ContentSafetyDomainError,
  DomainError
} from "@narrative-maestro/core";
import type {
  AuthService,
  ChapterPublishResult,
  ChapterRecord,
  ChapterService,
  ChapterVersionContent,
  ChapterVersionDiff,
  ChapterVersionListItem,
  OutlineService,
  OutlineRecord,
  OutlineTreeNode,
  ProjectRecord,
  ProjectService,
  RuleRecord,
  RuleService,
  SaveDraftCommand,
  TenantRecord,
  UserRecord
} from "@narrative-maestro/core";
import {
  OutlineNodeResourceSchema,
  OutlineTreeResponseSchema,
  RuleResourceSchema
} from "@narrative-maestro/shared";

import { createApp } from "../../apps/api/src/app.ts";
import {
  createUnexpectedMaterialService,
  createUnexpectedChapterService
} from "../helpers/chapter-service.ts";
import { createUnexpectedOutlineService } from "../helpers/outline-service.ts";
import { createUnexpectedDirectorSideService } from "../helpers/director-side-service.ts";
import { createUnexpectedReviewerService } from "../helpers/reviewer-service.ts";
import { loadAppConfig } from "../../apps/api/src/config/env.ts";
import { disposeDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import {
  CHAPTER_LIST_PAGE_SIZE,
  createChapterListInfiniteQueryOptions,
  createOutlineTreeQueryOptions
} from "../../apps/web/src/api/query-options.ts";
import { createAppQueryClient } from "../../apps/web/src/api/query-policy.ts";
import { fetchChapterListPage } from "../../apps/web/src/features/chapters/api.ts";
import { projectAuthoritativeChapters } from "../../apps/web/src/features/chapters/use-chapter-list.ts";
import { fetchOutlineTree } from "../../apps/web/src/features/outline/api.ts";
import {
  rulePatchBodyFromForm,
  rulePatchFormFromRule,
  snapshotRule
} from "../../apps/web/src/features/rules/patch-draft.ts";

const TS = new Date("2026-06-14T00:00:00.000Z");
const PROJECT_ID = "00000000-0000-7000-8000-000000000100";
const CHAPTER_ID = "00000000-0000-7000-8000-000000000200";
const VOLUME_ID = "00000000-0000-7000-8000-000000000300";
const SESSION_ID = "00000000-0000-7000-8000-000000000400";
const RULE_ID = "00000000-0000-7000-8000-000000000400";

const fakeUser: UserRecord = {
  id: "00000000-0000-7000-8000-000000000001",
  name: "测试用户",
  email: "u@test.local",
  emailVerified: null,
  image: null,
  timezone: "Asia/Shanghai",
  createdAt: TS,
  updatedAt: TS
};
const fakeTenant: TenantRecord = {
  id: "00000000-0000-7000-8000-000000000010",
  name: "测试工作区",
  ownerUserId: fakeUser.id,
  plan: "free",
  createdAt: TS
};
const fakeProject: ProjectRecord = {
  id: PROJECT_ID,
  tenantId: fakeTenant.id,
  title: "我的书",
  templateId: "xuanhuan",
  status: "INSPIRATION",
  guidanceLevel: "balanced",
  autoAdvance: false,
  modelPreferences: {},
  styleConfig: {},
  monthlyCostLimitMicrounits: 30_000_000,
  currency: "CNY",
  gitRepoPath: `repos/${PROJECT_ID}`,
  deletedAt: null,
  createdAt: TS,
  updatedAt: TS
};
const fakeChapter: ChapterRecord = {
  id: CHAPTER_ID,
  tenantId: fakeTenant.id,
  projectId: PROJECT_ID,
  volumeId: VOLUME_ID,
  chapterNumber: 1,
  filePath: "chapters/v01/ch001.md",
  title: "第一章",
  status: "BACKLOG",
  draftSubstate: null,
  gitRef: null,
  currentVersionId: null,
  storyArcId: null,
  summary: null,
  draftContentTemp: null,
  draftRevision: 1,
  draftSessionId: null,
  draftUpdatedAt: null,
  draftBaseChapterRevision: null,
  draftBaseGitRef: null,
  revision: 1,
  deletedAt: null,
  createdAt: TS,
  updatedAt: TS
};
const fakeRule: RuleRecord = {
  id: RULE_ID,
  tenantId: fakeTenant.id,
  projectId: PROJECT_ID,
  volumeId: VOLUME_ID,
  chapterNumber: 1,
  detailedOutline: "主角发现粮仓账目异常",
  writingConstraints: { pov: "third_person_limited" },
  hookDesign: { ending_hook: "账册缺页" },
  revision: 1,
  deletedAt: null,
  createdAt: TS,
  updatedAt: TS
};

const chapterSummaryCurrent = {
  id: CHAPTER_ID,
  project_id: PROJECT_ID,
  volume_id: VOLUME_ID,
  chapter_number: 1,
  title: "第一章",
  status: "BACKLOG",
  draft_substate: null,
  git_ref: null,
  revision: 1,
  draft_revision: 1,
  draft_updated_at: null,
  has_unpublished_draft: false,
  created_at: TS.toISOString(),
  updated_at: TS.toISOString()
};
const chapterConflictCases = [
  {
    code: "chapter.revision_conflict" as const,
    params: { chapter_id: CHAPTER_ID, expected_revision: 2, actual_revision: 1 },
    current: chapterSummaryCurrent
  },
  {
    code: "chapter.draft_revision_conflict" as const,
    params: { chapter_id: CHAPTER_ID, expected_revision: 2, actual_revision: 1 },
    current: {
      chapter_id: CHAPTER_ID,
      draft_revision: 1,
      draft_content_temp: null,
      draft_updated_at: null,
      draft_session_id: null,
      draft_base_chapter_revision: null,
      draft_base_git_ref: null
    }
  },
  {
    code: "chapter.git_ref_conflict" as const,
    params: { chapter_id: CHAPTER_ID, expected_git_ref: "deadbeef", actual_git_ref: null },
    current: { chapter_id: CHAPTER_ID, chapter_revision: 1, git_ref: null }
  }
];

const fakeAuthService: AuthService = {
  ensureDefaultTenant: () => Promise.reject(new Error("stub")),
  startSession: () => Promise.reject(new Error("stub")),
  resolveSession: (token) =>
    Promise.resolve(token === "good" ? { user: fakeUser, tenant: fakeTenant } : null),
  endSession: () => Promise.resolve()
};

const config = loadAppConfig({ NODE_ENV: "test" });
const reject = (): Promise<never> => Promise.reject(new Error("service method not used in this case"));

// 用部分覆盖构造测试 app：未覆盖的 service 方法默认 reject（被调到即测试失败，反证未走预期分支）。
function buildApp(
  over: {
    project?: Partial<ProjectService>;
    chapter?: Partial<ChapterService>;
    rule?: Partial<RuleService>;
    outline?: Partial<OutlineService>;
  } = {}
) {
  const projectService: ProjectService = {
    createProject: reject,
    listProjects: reject,
    getProject: reject,
    patchProject: reject,
    deleteProject: reject,
    ...over.project
  };
  const chapterService: ChapterService = { ...createUnexpectedChapterService(), ...over.chapter };
  const ruleService: RuleService = {
    createRule: reject,
    listRules: reject,
    patchRule: reject,
    ...over.rule
  };
  return createApp({
    materialService: createUnexpectedMaterialService(),
    authService: fakeAuthService,
    projectService,
    chapterService,
    ruleService,
    outlineService: { ...createUnexpectedOutlineService(), ...over.outline },
    directorService: {
      getWriting: reject,
      listMessages: reject,
      createMessage: reject,
      advanceStage: reject,
      close: () => Promise.resolve()
    },
    directorSideService: createUnexpectedDirectorSideService(),
    writerGenerationService: { startGeneration: reject, close: () => Promise.resolve() },
    reviewerService: createUnexpectedReviewerService(),
    config
  });
}

// 读请求只需 session cookie；写请求加 CSRF 双提交 + Idempotency-Key。
const readHeaders = { Cookie: "nm.session=good" };
function writeHeaders(idempotencyKey?: string): Record<string, string> {
  const h: Record<string, string> = {
    Cookie: "nm.session=good; nm.csrf=csrf1",
    "X-CSRF-Token": "csrf1",
    "content-type": "application/json"
  };
  if (idempotencyKey !== undefined) {
    h["Idempotency-Key"] = idempotencyKey;
  }
  return h;
}
it.each(["GET", "POST"])("未配置设置码管理员时 %s 仍返回不可用的标准错误且不缓存", async (method) => {
  const app = buildApp();
  const response = await app.request("/api/v1/account/author-setup", {
    method,
    headers: method === "GET" ? readHeaders : writeHeaders(),
    ...(method === "POST" && { body: "{}" })
  });
  expect(response.status).toBe(404);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(await response.json()).toMatchObject({ error_code: "auth.author_setup_unavailable" });
});

const CREATE_BODY = JSON.stringify({
  title: "我的书",
  template_id: "xuanhuan",
  guidance_level: "balanced",
  auto_advance: false
});
const OVERSIZED_PROJECT_BODY = JSON.stringify({ title: "x".repeat(70 * 1024) });

describe("#195 Outline 读取 API", () => {
  const outlineId = (index: number): string =>
    `00000000-0000-7000-8000-${index.toString(16).padStart(12, "0")}`;
  const outlineRow = (index: number, parent: number | null): OutlineRecord => ({
    id: outlineId(index),
    tenantId: fakeTenant.id,
    projectId: PROJECT_ID,
    parentId: parent === null ? null : outlineId(parent),
    orderIndex: 0,
    nodeType: "act",
    title: `节点 ${index}`,
    body: '内容\n"',
    metadata: { ["__proto__"]: { title: "特殊键" } },
    revision: 1,
    deletedAt: null,
    createdAt: TS,
    updatedAt: TS
  });

  it("活动空树走正常封套并传递认证租户", async () => {
    const getTree = vi.fn<OutlineService["getTree"]>(() =>
      Promise.resolve({ projectId: PROJECT_ID, nodes: [] })
    );
    const app = buildApp({ outline: { getTree } });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/outline`, { headers: readHeaders });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toMatchObject({ data: { project_id: PROJECT_ID, nodes: [] }, meta: {} });
    expect(getTree).toHaveBeenCalledWith(expect.objectContaining({ tenantId: fakeTenant.id }), PROJECT_ID);
  });

  it("前端 query 通过真实 GET 路由读取空树和嵌套树", async () => {
    const rows = [outlineRow(1, null), outlineRow(2, 1), outlineRow(3, 2)];
    const getTree = vi
      .fn<OutlineService["getTree"]>()
      .mockResolvedValueOnce({ projectId: PROJECT_ID, nodes: [] })
      .mockResolvedValueOnce(buildOutlineTree(PROJECT_ID, fakeTenant.id, rows));
    const app = buildApp({ outline: { getTree } });
    const fetchRoute = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("Cookie", readHeaders.Cookie);
      const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return app.request(path, { ...init, headers });
    });
    vi.stubGlobal("fetch", fetchRoute);
    const client = createAppQueryClient("server");
    try {
      const options = createOutlineTreeQueryOptions(PROJECT_ID, fetchOutlineTree);
      expect((await client.query(options)).nodes).toEqual([]);
      await client.invalidateQueries({ queryKey: options.queryKey, exact: true });
      const result = await client.query(options);
      expect(result.project_id).toBe(PROJECT_ID);
      expect(result.nodes[0]?.children[0]?.children[0]?.id).toBe(outlineId(3));
      expect(fetchRoute).toHaveBeenCalledTimes(2);
      expect(getTree).toHaveBeenCalledWith(expect.objectContaining({ tenantId: fakeTenant.id }), PROJECT_ID);
    } finally {
      client.clear();
      await disposeDefaultAuthEpochCoordinator();
      vi.unstubAllGlobals();
    }
  });

  it("未认证、非法项目和业务 not_found 不返回部分树", async () => {
    const getTree = vi.fn<OutlineService["getTree"]>(() =>
      Promise.reject(new DomainError("project.not_found", { params: { project_id: PROJECT_ID } }))
    );
    const app = buildApp({ outline: { getTree } });
    const unauth = await app.request(`/api/v1/projects/${PROJECT_ID}/outline`);
    expect(unauth.status).toBe(401);
    const invalid = await app.request("/api/v1/projects/not-a-uuid/outline", { headers: readHeaders });
    expect(invalid.status).toBe(404);
    expect(await invalid.json()).toMatchObject({ error_code: "project.not_found" });
    expect(getTree).not.toHaveBeenCalled();
    const missing = await app.request(`/api/v1/projects/${PROJECT_ID}/outline`, { headers: readHeaders });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error_code: "project.not_found" });
  });

  it("错误的树归属返回 500，不向客户端提交部分成功", async () => {
    const tree = buildOutlineTree(PROJECT_ID, fakeTenant.id, [outlineRow(1, null)]);
    const app = buildApp({
      outline: { getTree: () => Promise.resolve({ ...tree, projectId: outlineId(9) }) }
    });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/outline`, { headers: readHeaders });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error_code: "system.unknown" });
  });

  it("字段校验失败或序列化后段出现非法值时返回完整的 500 错误", async () => {
    const metadata = Object.fromEntries(Array.from({ length: 3000 }, (_, index) => [`k${index}`, 0]));
    for (const record of [
      { ...outlineRow(1, null), title: "" },
      { ...outlineRow(1, null), metadata: { ...metadata, bad: undefined } }
    ]) {
      const tree = buildOutlineTree(PROJECT_ID, fakeTenant.id, [record]);
      const app = buildApp({ outline: { getTree: () => Promise.resolve(tree) } });
      const res = await app.request(`/api/v1/projects/${PROJECT_ID}/outline`, { headers: readHeaders });
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ error_code: "system.unknown" });
    }
  });

  it("意外出现的节点引用环在 wire 映射阶段失败", async () => {
    const record = outlineRow(1, null);
    const children: OutlineTreeNode[] = [];
    const root: OutlineTreeNode = { record, children };
    children.push(root);
    const app = buildApp({
      outline: {
        getTree: () => Promise.resolve({ projectId: PROJECT_ID, nodes: [root] })
      }
    });
    const response = await app.request(`/api/v1/projects/${PROJECT_ID}/outline`, { headers: readHeaders });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error_code: "system.unknown" });
  });

  it("2,500 层树经真实 HTTP 响应和共享 schema 完整往返", async () => {
    const rows = Array.from({ length: 2500 }, (_, index) =>
      outlineRow(index + 1, index === 0 ? null : index)
    );
    const tree = buildOutlineTree(PROJECT_ID, fakeTenant.id, rows);
    const app = buildApp({ outline: { getTree: () => Promise.resolve(tree) } });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/outline`, { headers: readHeaders });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown };
    const parsed = OutlineTreeResponseSchema.parse(body.data);
    let node = parsed.nodes[0];
    let count = 0;
    while (node !== undefined) {
      expect(node.id).toBe(outlineId(count + 1));
      count += 1;
      node = node.children[0];
    }
    expect(count).toBe(2500);
    expect(parsed.nodes[0]?.metadata).toEqual({ ["__proto__"]: { title: "特殊键" } });
  }, 20000);
});

describe("#197 Outline 更新 API", () => {
  it("历史深层 metadata 可在成功和 revision 冲突响应中完整返回", async () => {
    let nested: unknown = "叶子";
    for (let index = 0; index < 12000; index += 1) nested = { nested };
    const metadata = { nested };
    const record: OutlineRecord = {
      id: RULE_ID,
      tenantId: fakeTenant.id,
      projectId: PROJECT_ID,
      parentId: null,
      orderIndex: 0,
      nodeType: "act",
      title: "节点",
      body: "",
      metadata,
      revision: 1,
      deletedAt: null,
      createdAt: TS,
      updatedAt: TS
    };
    const current = {
      id: record.id,
      project_id: record.projectId,
      parent_id: null,
      order_index: 0,
      node_type: "act",
      title: "节点",
      body: "",
      metadata,
      revision: 1
    };
    const app = buildApp({ outline: { patchOutline: () => Promise.resolve(record) } });
    const success = await app.request(`/api/v1/outlines/${RULE_ID}`, {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({ revision: 1 })
    });
    expect(success.status).toBe(200);
    const successBody = (await success.json()) as { data: unknown };
    const successfulNode = OutlineNodeResourceSchema.parse(successBody.data);
    const conflictApp = buildApp({
      outline: {
        patchOutline: () =>
          Promise.reject(
            new ConflictDomainError("outline.revision_conflict", current, { params: { outline_id: RULE_ID } })
          )
      }
    });
    const conflict = await conflictApp.request(`/api/v1/outlines/${RULE_ID}`, {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({ revision: 1 })
    });
    expect(conflict.status).toBe(409);
    const conflictBody = (await conflict.json()) as { current: unknown };
    const currentNode = OutlineNodeResourceSchema.parse(conflictBody.current);
    for (const metadataValue of [successfulNode.metadata, currentNode.metadata]) {
      let value: unknown = metadataValue["nested"];
      for (let index = 0; index < 12000; index += 1) value = Reflect.get(Object(value), "nested");
      expect(value).toBe("叶子");
    }
  });
});

describe("#198 深层 JSON 统一响应", () => {
  it("普通、列表、幂等成功及冲突响应均能返回深层历史 Rule 数据", async () => {
    let deep: unknown = 7;
    for (let index = 0; index < 5000; index += 1) deep = { nested: deep };
    const writingConstraints = { nested: deep };
    const record: RuleRecord = { ...fakeRule, writingConstraints };
    const current = {
      id: record.id,
      project_id: record.projectId,
      volume_id: record.volumeId,
      chapter_number: record.chapterNumber,
      detailed_outline: record.detailedOutline,
      writing_constraints: writingConstraints,
      hook_design: record.hookDesign,
      revision: record.revision
    };
    const app = buildApp({
      rule: {
        patchRule: () => Promise.resolve(record),
        listRules: () => Promise.resolve({ items: [record], nextCursor: null }),
        createRule: () => Promise.resolve({ replayed: true, responseStatus: 201, responseBody: current })
      }
    });
    const update = await app.request(`/api/v1/rules/${RULE_ID}`, {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({ revision: 1 })
    });
    expect(update.status).toBe(200);
    const updateBody = (await update.json()) as { data: unknown };
    const list = await app.request(`/api/v1/projects/${PROJECT_ID}/rules`, { headers: readHeaders });
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { data: unknown[] };
    const snapshot = snapshotRule(listBody.data[0]);
    const original = rulePatchFormFromRule(snapshot);
    expect(original.writing_constraints).toBe(`${'{"nested":'.repeat(5001)}7${"}".repeat(5001)}`);
    expect(rulePatchBodyFromForm(snapshot, original, { ...original, detailed_outline: "只改细纲" })).toEqual({
      revision: snapshot.revision,
      detailed_outline: "只改细纲"
    });
    const replay = await app.request(`/api/v1/projects/${PROJECT_ID}/rules`, {
      method: "POST",
      headers: writeHeaders(`rule.create:${PROJECT_ID}`),
      body: JSON.stringify({ chapter_number: 1, detailed_outline: "细纲" })
    });
    expect(replay.status).toBe(201);
    const replayBody = (await replay.json()) as { data: unknown };
    const conflictApp = buildApp({
      rule: {
        patchRule: () =>
          Promise.reject(
            new ConflictDomainError("rule.revision_conflict", current, { params: { rule_id: RULE_ID } })
          ),
        createRule: () =>
          Promise.resolve({
            replayed: true,
            responseStatus: 409,
            responseBody: { error_code: "rule.revision_conflict", params: { rule_id: RULE_ID }, current }
          })
      }
    });
    const conflict = await conflictApp.request(`/api/v1/rules/${RULE_ID}`, {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({ revision: 1 })
    });
    expect(conflict.status).toBe(409);
    const conflictBody = (await conflict.json()) as { current: unknown };
    const replayConflict = await conflictApp.request(`/api/v1/projects/${PROJECT_ID}/rules`, {
      method: "POST",
      headers: writeHeaders(`rule.create:${PROJECT_ID}`),
      body: JSON.stringify({ chapter_number: 1, detailed_outline: "细纲" })
    });
    expect(replayConflict.status).toBe(409);
    const replayConflictBody = (await replayConflict.json()) as { current: unknown };
    for (const wire of [
      updateBody.data,
      listBody.data[0],
      replayBody.data,
      conflictBody.current,
      replayConflictBody.current
    ]) {
      let value: unknown = RuleResourceSchema.parse(wire).writing_constraints["nested"];
      for (let index = 0; index < 5000; index += 1) value = Reflect.get(Object(value), "nested");
      expect(value).toBe(7);
    }
  });
});

describe("A.08 业务路由", () => {
  it("POST /projects 首次 → 201 + domain→wire 资源（无 git_repo_path、git_repo_ready=true）", async () => {
    const app = buildApp({
      project: { createProject: () => Promise.resolve({ replayed: false, result: fakeProject }) }
    });
    const res = await app.request("/api/v1/projects", {
      method: "POST",
      headers: writeHeaders(`project.create:${PROJECT_ID}`),
      body: CREATE_BODY
    });
    expect(res.status).toBe(201);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      data: { id: PROJECT_ID, title: "我的书", template_id: "xuanhuan", git_repo_ready: true }
    });
    expect(JSON.stringify(body)).not.toContain("git_repo_path");
  });

  it("POST /projects 重放命中 → 用首次快照 + status，不重跑业务", async () => {
    const snapshot = { id: PROJECT_ID, title: "我的书", status: "INSPIRATION" };
    const app = buildApp({
      project: {
        createProject: () => Promise.resolve({ replayed: true, responseStatus: 201, responseBody: snapshot })
      }
    });
    const res = await app.request("/api/v1/projects", {
      method: "POST",
      headers: writeHeaders(`project.create:${PROJECT_ID}`),
      body: CREATE_BODY
    });
    expect(res.status).toBe(201);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ data: snapshot });
  });

  it("POST /projects 缺 Idempotency-Key → 400 request.idempotency_required（service 不被调）", async () => {
    const app = buildApp(); // createProject 默认 reject：被调到即测试失败
    const res = await app.request("/api/v1/projects", {
      method: "POST",
      headers: writeHeaders(),
      body: CREATE_BODY
    });
    expect(res.status).toBe(400);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ error_code: "request.idempotency_required" });
  });

  it("#86 POST /projects 标题含 NUL → 400，且不进入 service/UoW/Gitea", async () => {
    const createProject = vi.fn<ProjectService["createProject"]>(() =>
      Promise.reject(new Error("NUL 应在 API schema 边界被拒绝"))
    );
    const app = buildApp({ project: { createProject } });
    const res = await app.request("/api/v1/projects", {
      method: "POST",
      headers: writeHeaders(`project.create:${PROJECT_ID}`),
      body: JSON.stringify({
        title: "坏\u0000标题",
        template_id: "xuanhuan",
        guidance_level: "balanced",
        auto_advance: false
      })
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.validation_failed" });
    expect(createProject).not.toHaveBeenCalled();
  });

  it("POST /projects 幂等键 scope 与 operation_type 不一致 → 400 request.invalid_idempotency_key", async () => {
    const app = buildApp();
    const res = await app.request("/api/v1/projects", {
      method: "POST",
      headers: writeHeaders(`chapter.create:${PROJECT_ID}`),
      body: CREATE_BODY
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.invalid_idempotency_key" });
  });

  it("POST /projects 幂等键 ID 非 UUID → 400 request.invalid_idempotency_key", async () => {
    const app = buildApp();
    const res = await app.request("/api/v1/projects", {
      method: "POST",
      headers: writeHeaders("project.create:not-a-uuid"),
      body: CREATE_BODY
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.invalid_idempotency_key" });
  });

  it("POST /projects 缺 X-CSRF-Token → 403（真写路由被 CSRF 守护）", async () => {
    const app = buildApp();
    const res = await app.request("/api/v1/projects", {
      method: "POST",
      headers: { Cookie: "nm.session=good", "content-type": "application/json" },
      body: CREATE_BODY
    });
    expect(res.status).toBe(403);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ error_code: "auth.csrf_invalid" });
  });

  it("#77 POST /projects 超 64 KiB → 413，且不调用 service", async () => {
    const createProject = vi.fn<ProjectService["createProject"]>(() =>
      Promise.reject(new Error("超限请求不应调用 service"))
    );
    const app = buildApp({ project: { createProject } });
    const res = await app.request("/api/v1/projects", {
      method: "POST",
      headers: writeHeaders(`project.create:${PROJECT_ID}`),
      body: OVERSIZED_PROJECT_BODY
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({
      error_code: "request.body_too_large",
      params: { max_bytes: 64 * 1024 }
    });
    expect(createProject).not.toHaveBeenCalled();
  });

  it("#77 auth/CSRF 先于 body limit：无 session 返回 401，缺 CSRF 返回 403，均不调用 service", async () => {
    const createProject = vi.fn<ProjectService["createProject"]>(() =>
      Promise.reject(new Error("前置边界拒绝后不应调用 service"))
    );
    const app = buildApp({ project: { createProject } });
    const unauthenticated = await app.request("/api/v1/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: OVERSIZED_PROJECT_BODY
    });
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toMatchObject({ error_code: "auth.session_expired" });

    const csrfInvalid = await app.request("/api/v1/projects", {
      method: "POST",
      headers: { Cookie: "nm.session=good", "content-type": "application/json" },
      body: OVERSIZED_PROJECT_BODY
    });
    expect(csrfInvalid.status).toBe(403);
    expect(await csrfInvalid.json()).toMatchObject({ error_code: "auth.csrf_invalid" });
    expect(createProject).not.toHaveBeenCalled();
  });

  it("#77 /api/auth/* 使用 compact 32 KiB 档", async () => {
    const res = await buildApp().request("/api/auth/dev-login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "x".repeat(40 * 1024) })
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({
      error_code: "request.body_too_large",
      params: { max_bytes: 32 * 1024 }
    });
  });

  it("POST /projects 标题冲突 → service 抛 DomainError → 边界翻译成 409 project.title_conflict", async () => {
    const app = buildApp({
      project: {
        createProject: () =>
          Promise.reject(new DomainError("project.title_conflict", { params: { title: "我的书" } }))
      }
    });
    const res = await app.request("/api/v1/projects", {
      method: "POST",
      headers: writeHeaders(`project.create:${PROJECT_ID}`),
      body: CREATE_BODY
    });
    expect(res.status).toBe(409);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ error_code: "project.title_conflict", params: { title: "我的书" } });
  });

  it("GET /projects → 列表 envelope（summary + page meta）", async () => {
    const app = buildApp({
      project: { listProjects: () => Promise.resolve({ items: [fakeProject], nextCursor: null }) }
    });
    const res = await app.request("/api/v1/projects", { headers: readHeaders });
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      data: [{ id: PROJECT_ID, title: "我的书", status: "INSPIRATION" }],
      page: { next_cursor: null, has_more: false }
    });
  });

  it("GET /projects?limit=100 → clamp 到项目列表上限 50，service 与 page meta 口径一致", async () => {
    let seenLimit = 0;
    const app = buildApp({
      project: {
        listProjects: (_ctx, query) => {
          seenLimit = query.limit;
          return Promise.resolve({ items: [], nextCursor: null });
        }
      }
    });
    const res = await app.request("/api/v1/projects?limit=100", { headers: readHeaders });
    expect(res.status).toBe(200);
    expect(seenLimit).toBe(50);
    expect(await res.json()).toMatchObject({
      page: { cursor: null, next_cursor: null, limit: 50, has_more: false }
    });
  });

  it("GET /projects?status=WRITING → 严格校验并把过滤条件传入 service", async () => {
    const app = buildApp({
      project: {
        listProjects: (_ctx, query) => {
          expect(query.status).toBe("WRITING");
          return Promise.resolve({ items: [], nextCursor: null });
        }
      }
    });
    const res = await app.request("/api/v1/projects?status=WRITING", { headers: readHeaders });
    expect(res.status).toBe(200);
  });

  it("GET /projects?status=INVALID → 400 request.validation_failed（service 不被调）", async () => {
    const res = await buildApp().request("/api/v1/projects?status=INVALID", { headers: readHeaders });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.validation_failed" });
  });

  it("GET /projects?cursor= 合法字符集但坏游标 → service 抛 request.invalid_cursor → 400（#27）", async () => {
    // cursor 字符集合法（base64url），故过 parsePageQuery 的字符集闸、进到 service；repo 的 decodeAndParseCursor
    // 对「解码非 JSON / 跨列表形状不符」抛 DomainError('request.invalid_cursor')。此处 mock service 直接抛该
    // DomainError，验证 apps/api 边界把它映射成 400（而非 repo 裸抛 SyntaxError/ZodError 被吞成 500）。
    const app = buildApp({
      project: { listProjects: () => Promise.reject(new DomainError("request.invalid_cursor")) }
    });
    const res = await app.request("/api/v1/projects?cursor=bm90LWpzb24", { headers: readHeaders });
    expect(res.status).toBe(400);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ error_code: "request.invalid_cursor" });
  });

  it("GET /projects/{id} → 200 资源", async () => {
    const app = buildApp({ project: { getProject: () => Promise.resolve(fakeProject) } });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}`, { headers: readHeaders });
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ data: { id: PROJECT_ID } });
  });

  it("GET /projects/{非 UUID} → project.not_found，params 使用 wire project_id（service 不被调）", async () => {
    const app = buildApp(); // getProject 默认 reject
    const res = await app.request("/api/v1/projects/not-a-uuid", { headers: readHeaders });
    expect(res.status).toBe(404);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      error_code: "project.not_found",
      params: { project_id: "not-a-uuid" }
    });
    expect(body).not.toHaveProperty("params.projectId");
  });

  it("GET /projects/{id} service 抛同一 project.not_found → 保持相同 snake_case params shape", async () => {
    const app = buildApp({
      project: {
        getProject: () =>
          Promise.reject(new DomainError("project.not_found", { params: { project_id: PROJECT_ID } }))
      }
    });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}`, { headers: readHeaders });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      error_code: "project.not_found",
      params: { project_id: PROJECT_ID }
    });
  });

  it("PATCH /projects/{id} 空 body → 短路回当前资源（patchProject 不被调）", async () => {
    const app = buildApp({ project: { getProject: () => Promise.resolve(fakeProject) } });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}`, {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({})
    });
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ data: { id: PROJECT_ID } });
  });

  it("PATCH /projects/{id} 带字段 → 调 patchProject → 200", async () => {
    const updated: ProjectRecord = { ...fakeProject, title: "新名" };
    const app = buildApp({ project: { patchProject: () => Promise.resolve(updated) } });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}`, {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({ title: "新名" })
    });
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ data: { title: "新名" } });
  });

  it("PATCH /projects/{id} 的特殊 JSON 键完整进入 service 并出现在响应中", async () => {
    const special = { ["__proto__"]: { sentinel: 1 }, constructor: "配置" };
    const patchProject = vi.fn<ProjectService["patchProject"]>((_ctx, _request, _projectId, command) => {
      expect(JSON.stringify(command.modelPreferences)).toBe(JSON.stringify(special));
      return Promise.resolve({ ...fakeProject, modelPreferences: command.modelPreferences ?? {} });
    });
    const app = buildApp({ project: { patchProject } });
    const response = await app.request(`/api/v1/projects/${PROJECT_ID}`, {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({ model_preferences: special })
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(
      '"model_preferences":{"__proto__":{"sentinel":1},"constructor":"配置"}'
    );
    expect(patchProject).toHaveBeenCalledOnce();
  });

  it("#86 PATCH /projects/{id} JSONB 字符串值含 NUL → 400，且不进入 service", async () => {
    const patchProject = vi.fn<ProjectService["patchProject"]>(() =>
      Promise.reject(new Error("NUL 应在 API schema 边界被拒绝"))
    );
    const app = buildApp({ project: { patchProject } });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}`, {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({ model_preferences: { nested: { value: "坏\u0000值" } } })
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.validation_failed" });
    expect(patchProject).not.toHaveBeenCalled();
  });

  it("特殊键内的 NUL 在 Project / Rule HTTP 入站即被拒绝", async () => {
    const patchProject = vi.fn<ProjectService["patchProject"]>(reject);
    const createRule = vi.fn<RuleService["createRule"]>(reject);
    const app = buildApp({ project: { patchProject }, rule: { createRule } });
    const invalid = { ["__proto__"]: { hidden: "坏\u0000值" } };
    const projectResponse = await app.request(`/api/v1/projects/${PROJECT_ID}`, {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({ model_preferences: invalid })
    });
    const ruleResponse = await app.request(`/api/v1/projects/${PROJECT_ID}/rules`, {
      method: "POST",
      headers: writeHeaders(`rule.create:${RULE_ID}`),
      body: JSON.stringify({ chapter_number: 1, detailed_outline: "", writing_constraints: invalid })
    });
    expect(projectResponse.status).toBe(400);
    expect(ruleResponse.status).toBe(400);
    expect(await projectResponse.json()).toMatchObject({ error_code: "request.validation_failed" });
    expect(await ruleResponse.json()).toMatchObject({ error_code: "request.validation_failed" });
    expect(patchProject).not.toHaveBeenCalled();
    expect(createRule).not.toHaveBeenCalled();
  });

  it("PATCH /projects/{id} 改名冲突 → 409 project.title_conflict + title params", async () => {
    const app = buildApp({
      project: {
        patchProject: () =>
          Promise.reject(new DomainError("project.title_conflict", { params: { title: "重名" } }))
      }
    });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}`, {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({ title: "重名" })
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error_code: "project.title_conflict",
      params: { title: "重名" }
    });
  });

  it("DELETE /projects/{id} → 固定返回 project_id，不暴露内部 id 字段", async () => {
    const app = buildApp({ project: { deleteProject: () => Promise.resolve() } });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}`, {
      method: "DELETE",
      headers: writeHeaders()
    });
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ data: { project_id: PROJECT_ID, deleted: true } });
    expect(body).not.toHaveProperty("data.id");
  });

  it("POST /projects/{id}/chapters 首次 → 201 章节资源", async () => {
    const app = buildApp({
      chapter: { createChapter: () => Promise.resolve({ replayed: false, result: fakeChapter }) }
    });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/chapters`, {
      method: "POST",
      headers: writeHeaders(`chapter.create:${CHAPTER_ID}`),
      body: JSON.stringify({ chapter_number: 1, title: "第一章" })
    });
    expect(res.status).toBe(201);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      data: { id: CHAPTER_ID, project_id: PROJECT_ID, chapter_number: 1, has_unpublished_draft: false }
    });
  });

  it("POST /projects/{id}/chapters 缺 Idempotency-Key → request.idempotency_required", async () => {
    const app = buildApp(); // createChapter 默认 reject：被调到即测试失败
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/chapters`, {
      method: "POST",
      headers: writeHeaders(),
      body: JSON.stringify({ chapter_number: 1, title: "第一章" })
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.idempotency_required" });
  });

  it("#329 返回私稿的路由在认证、CSRF 及大小检查提前退出时同样禁止缓存", async () => {
    const app = buildApp();
    for (const [suffix, method] of [
      ["draft", "GET"],
      ["draft", "PATCH"],
      ["draft/discard", "POST"],
      ["publish", "POST"]
    ] as const) {
      const path = `/api/v1/chapters/${CHAPTER_ID}/${suffix}`;
      const denied = await app.request(path, { method });
      expect(denied.status).toBe(401);
      expect.soft(denied.headers.get("cache-control")).toBe("no-store");
      if (method === "GET") continue;
      const csrf = await app.request(path, { method, headers: readHeaders });
      expect(csrf.status).toBe(403);
      expect.soft(csrf.headers.get("cache-control")).toBe("no-store");
    }
    const oversized = await app.request(`/api/v1/chapters/${CHAPTER_ID}/draft/discard`, {
      method: "POST",
      headers: writeHeaders(`chapter.draft.discard:${CHAPTER_ID}`),
      body: JSON.stringify({ content: "x".repeat(70 * 1024) })
    });
    expect(oversized.status).toBe(413);
    expect.soft(oversized.headers.get("cache-control")).toBe("no-store");
  });

  it("GET /draft 仅凭已认证租户读取，返回 no-store，错误 ID 不进入 service", async () => {
    const getDraft = vi.fn<ChapterService["getDraft"]>().mockResolvedValue({
      ...fakeChapter,
      draftRevision: 3,
      draftUpdatedAt: TS,
      draftSessionId: SESSION_ID,
      draftContentTemp: ""
    });
    const app = buildApp({ chapter: { getDraft } });
    const path = `/api/v1/chapters/${CHAPTER_ID}/draft`;
    expect((await app.request(path)).status).toBe(401);
    const invalid = await app.request("/api/v1/chapters/not-a-uuid/draft", { headers: readHeaders });
    expect(invalid.status).toBe(404);
    expect(await invalid.json()).toMatchObject({ error_code: "chapter.not_found" });
    expect(getDraft).not.toHaveBeenCalled();
    const response = await app.request(path, { headers: readHeaders });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(getDraft).toHaveBeenCalledExactlyOnceWith(
      { tenantId: fakeTenant.id, userId: fakeUser.id, userName: fakeUser.name },
      CHAPTER_ID
    );
    expect(await response.json()).toMatchObject({
      data: {
        chapter_id: CHAPTER_ID,
        draft_content_temp: "",
        draft_session_id: SESSION_ID,
        draft_revision: 3,
        draft_updated_at: TS.toISOString(),
        has_unpublished_draft: true
      }
    });
  });

  it("GET /draft 不得把内部损坏的数据包装为正常草稿或暴露正文", async () => {
    const app = buildApp({
      chapter: {
        getDraft: () =>
          Promise.resolve({ ...fakeChapter, draftContentTemp: "未公开文本", draftUpdatedAt: TS })
      }
    });
    const response = await app.request(`/api/v1/chapters/${CHAPTER_ID}/draft`, { headers: readHeaders });
    expect(response.status).toBe(500);
    const error: unknown = await response.json();
    expect(error).toMatchObject({ error_code: "system.unknown" });
    expect(JSON.stringify(error)).not.toContain("未公开文本");
  });

  it("#204 丢弃只映射章节和期望版本，使用持久 scope 与显式 false 回执", async () => {
    const key = `chapter.draft.discard:${CHAPTER_ID}`;
    const app = buildApp({
      chapter: {
        discardDraft: (ctx, request, command, opts) => {
          expect(ctx).toMatchObject({ tenantId: fakeTenant.id, userId: fakeUser.id });
          expect(request.traceId).toBeTruthy();
          expect(command).toEqual({ chapterId: CHAPTER_ID, expectedDraftRevision: 4 });
          expect(opts).toEqual({ operationType: "chapter.draft.discard", idempotencyKey: key });
          return Promise.resolve({
            replayed: false,
            result: { chapterId: CHAPTER_ID, draftRevision: 5, discarded: true }
          });
        }
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/draft/discard`, {
      method: "POST",
      headers: writeHeaders(key),
      body: JSON.stringify({ draft_revision: 4 })
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      data: { chapter_id: CHAPTER_ID, draft_revision: 5, discarded: true, has_unpublished_draft: false }
    });
  });

  it("#204 丢弃入口在调用 service 前拒绝错误 CSRF、scope、版本、会话及超限 body", async () => {
    const app = buildApp();
    const key = `chapter.draft.discard:${CHAPTER_ID}`;
    const valid = { draft_revision: 5 };
    for (const [headers, body, status, code] of [
      [{ ...writeHeaders(key), "X-CSRF-Token": "wrong" }, valid, 403, "auth.csrf_invalid"],
      [writeHeaders(), valid, 400, "request.idempotency_required"],
      [writeHeaders(`chapter.publish:${CHAPTER_ID}`), valid, 400, "request.invalid_idempotency_key"],
      [writeHeaders(key), { draft_revision: 0 }, 400, "request.validation_failed"],
      [writeHeaders(key), { ...valid, draft_session_id: SESSION_ID }, 400, "request.validation_failed"],
      [writeHeaders(key), { content: "x".repeat(70 * 1024) }, 413, "request.body_too_large"]
    ] as const) {
      const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/draft/discard`, {
        method: "POST",
        headers,
        body: JSON.stringify(body)
      });
      expect(res.status, code).toBe(status);
      expect(await res.json()).toMatchObject({ error_code: code });
    }
  });

  it("PATCH /chapters/{id}/draft 首次 → 200 DraftPatchResponse（sync_status=saved_to_l2）", async () => {
    let seenCommand: SaveDraftCommand | undefined;
    const app = buildApp({
      chapter: {
        saveDraft: (_ctx, command) => {
          seenCommand = command;
          return Promise.resolve({
            chapterId: CHAPTER_ID,
            draftRevision: 5,
            draftBaseChapterRevision: 7,
            draftBaseGitRef: "abcdeff",
            draftUpdatedAt: new Date("2026-05-26T00:00:01.000Z")
          });
        }
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/draft`, {
      method: "PATCH",
      headers: writeHeaders(), // 非幂等写：无需 Idempotency-Key，但 CSRF 双提交仍必需
      body: JSON.stringify({
        draft_content_temp: "作者编辑中的草稿",
        chapter_revision: 7,
        base_git_ref: "abcdeff",
        draft_revision: 4,
        draft_session_id: SESSION_ID,
        client_updated_at: "2026-05-26T00:00:00.000Z"
      })
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      data: {
        chapter_id: CHAPTER_ID,
        draft_revision: 5,
        draft_base_chapter_revision: 7,
        draft_base_git_ref: "abcdeff",
        draft_updated_at: "2026-05-26T00:00:01.000Z",
        sync_status: "saved_to_l2"
      }
    });
    // 路由 wire→domain 映射：client_updated_at 已按 schema 校验但不透传进 command（M1 服务端不消费）。
    expect(seenCommand).toEqual({
      chapterId: CHAPTER_ID,
      draftContentTemp: "作者编辑中的草稿",
      expectedDraftRevision: 4,
      expectedRevision: 7,
      expectedBaseGitRef: "abcdeff",
      draftSessionId: SESSION_ID
    });
  });

  it("PATCH /chapters/{id}/draft 缺 CSRF → 403 auth.csrf_invalid（非安全方法必过 CSRF）", async () => {
    const app = buildApp(); // saveDraft 默认 reject：被调到即测试失败
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/draft`, {
      method: "PATCH",
      headers: { Cookie: "nm.session=good", "content-type": "application/json" }, // 无 X-CSRF-Token
      body: JSON.stringify({
        draft_content_temp: "x",
        chapter_revision: 7,
        base_git_ref: "abcdeff",
        draft_revision: 4,
        draft_session_id: SESSION_ID,
        client_updated_at: "2026-05-26T00:00:00.000Z"
      })
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error_code: "auth.csrf_invalid" });
  });

  it("GET /projects/{id}/chapters 缺省 limit=50，并原样进入 page meta", async () => {
    let seenLimit = 0;
    const app = buildApp({
      chapter: {
        listChapters: (_ctx, projectId, query) => {
          expect(projectId).toBe(PROJECT_ID);
          seenLimit = query.limit;
          return Promise.resolve({ items: [], nextCursor: null });
        }
      }
    });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/chapters`, { headers: readHeaders });
    expect(res.status).toBe(200);
    expect(seenLimit).toBe(50);
    expect(await res.json()).toMatchObject({
      page: { cursor: null, next_cursor: null, limit: 50, has_more: false }
    });
  });

  it("前端章节 query 通过真实认证 GET 路由读取游标页并保留业务错误", async () => {
    const cursor = "bmV4dA";
    const badCursor = "YmFk";
    const second: ChapterRecord = {
      ...fakeChapter,
      id: "00000000-0000-7000-8000-000000000201",
      chapterNumber: 2,
      title: "第二章"
    };
    const listChapters = vi.fn<ChapterService["listChapters"]>((_ctx, _projectId, query) => {
      if (query.cursor === badCursor) return Promise.reject(new DomainError("request.invalid_cursor"));
      return Promise.resolve(
        query.cursor === cursor
          ? { items: [second], nextCursor: null }
          : { items: [fakeChapter], nextCursor: cursor }
      );
    });
    const app = buildApp({ chapter: { listChapters } });
    const fetchRoute = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("Cookie", readHeaders.Cookie);
      const path = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      return app.request(path, { ...init, headers });
    });
    vi.stubGlobal("fetch", fetchRoute);
    const client = createAppQueryClient("server");
    try {
      const options = createChapterListInfiniteQueryOptions(PROJECT_ID, fetchChapterListPage);
      const result = await client.infiniteQuery({ ...options, pages: 2 });
      expect(result.pageParams).toEqual([null, cursor]);
      expect(projectAuthoritativeChapters(result, PROJECT_ID).map((chapter) => chapter.id)).toEqual([
        CHAPTER_ID,
        second.id
      ]);
      expect(listChapters).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ tenantId: fakeTenant.id }),
        PROJECT_ID,
        { limit: CHAPTER_LIST_PAGE_SIZE }
      );
      expect(listChapters).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ tenantId: fakeTenant.id }),
        PROJECT_ID,
        { limit: CHAPTER_LIST_PAGE_SIZE, cursor }
      );
      await expect(
        fetchChapterListPage(
          { project_id: PROJECT_ID, limit: CHAPTER_LIST_PAGE_SIZE, cursor: badCursor },
          { signal: new AbortController().signal, traceId: SESSION_ID }
        )
      ).rejects.toMatchObject({ errorCode: "request.invalid_cursor", httpStatus: 400 });
      expect(fetchRoute).toHaveBeenCalledTimes(3);
    } finally {
      client.clear();
      await disposeDefaultAuthEpochCoordinator();
      vi.unstubAllGlobals();
    }
  });

  it("GET /projects/{id}/chapters 应用 status + volume_id 组合过滤", async () => {
    const app = buildApp({
      chapter: {
        listChapters: (_ctx, projectId, query) => {
          expect(projectId).toBe(PROJECT_ID);
          expect(query).toMatchObject({ status: "BACKLOG", volumeId: VOLUME_ID });
          return Promise.resolve({ items: [], nextCursor: null });
        }
      }
    });
    const res = await app.request(
      `/api/v1/projects/${PROJECT_ID}/chapters?status=BACKLOG&volume_id=${VOLUME_ID}`,
      { headers: readHeaders }
    );
    expect(res.status).toBe(200);
  });

  it.each(["status=INVALID", "volume_id=not-a-uuid"])(
    "GET /projects/{id}/chapters?%s → 400 request.validation_failed",
    async (query) => {
      const res = await buildApp().request(`/api/v1/projects/${PROJECT_ID}/chapters?${query}`, {
        headers: readHeaders
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error_code: "request.validation_failed" });
    }
  );

  it.each([
    "/api/v1/projects?limit=20junk",
    `/api/v1/projects/${PROJECT_ID}/chapters?limit=20junk`,
    `/api/v1/projects/${PROJECT_ID}/rules?limit=20junk`,
    `/api/v1/chapters/${CHAPTER_ID}/versions?limit=20junk`
  ])("列表端点 %s 严格拒绝非完整 integer limit", async (url) => {
    const res = await buildApp().request(url, { headers: readHeaders });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.validation_failed" });
  });

  it("GET /chapters/{id} → 200 章节资源", async () => {
    const app = buildApp({
      chapter: { getChapterDetail: () => Promise.resolve({ chapter: fakeChapter, latestReview: null }) }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}`, { headers: readHeaders });
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ data: { id: CHAPTER_ID, status: "BACKLOG" } });
  });

  it("GET /chapters/{id}?include_content=false → 只走元数据读，不调用正文方法", async () => {
    const app = buildApp({
      chapter: { getChapterDetail: () => Promise.resolve({ chapter: fakeChapter, latestReview: null }) }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}?include_content=false`, {
      headers: readHeaders
    });
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty("data.content_markdown");
  });

  it("GET /chapters/{id}?include_content=true → 返回 Gitea 当前正文", async () => {
    const gitRef = "a".repeat(40);
    const app = buildApp({
      chapter: {
        getChapterWithContent: () =>
          Promise.resolve({
            chapter: { ...fakeChapter, gitRef },
            latestReview: null,
            content: "当前章节正文"
          })
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}?include_content=true`, {
      headers: readHeaders
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      data: { id: CHAPTER_ID, git_ref: gitRef, content_markdown: "当前章节正文" }
    });
  });

  it.each(["1", "TRUE", "yes", ""])(
    "GET /chapters/{id}?include_content=%s → 400 request.validation_failed",
    async (value) => {
      const res = await buildApp().request(
        `/api/v1/chapters/${CHAPTER_ID}?include_content=${encodeURIComponent(value)}`,
        { headers: readHeaders }
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error_code: "request.validation_failed" });
    }
  );

  it("include_content=true 且无当前 git_ref → 404 gitea.version_not_found", async () => {
    const app = buildApp({
      chapter: {
        getChapterWithContent: () =>
          Promise.reject(
            new DomainError("gitea.version_not_found", {
              params: { chapter_id: CHAPTER_ID, sha: null }
            })
          )
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}?include_content=true`, {
      headers: readHeaders
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error_code: "gitea.version_not_found" });
  });

  it("GET /chapters/{非 UUID} → chapter.not_found，params 使用 wire chapter_id（service 不被调）", async () => {
    const app = buildApp();
    const res = await app.request("/api/v1/chapters/not-a-uuid", { headers: readHeaders });
    expect(res.status).toBe(404);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      error_code: "chapter.not_found",
      params: { chapter_id: "not-a-uuid" }
    });
    expect(body).not.toHaveProperty("params.chapterId");
  });

  it("GET /chapters/{id} service 抛同一 chapter.not_found → 保持相同 snake_case params shape", async () => {
    const app = buildApp({
      chapter: {
        getChapterDetail: () =>
          Promise.reject(new DomainError("chapter.not_found", { params: { chapter_id: CHAPTER_ID } }))
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}`, { headers: readHeaders });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      error_code: "chapter.not_found",
      params: { chapter_id: CHAPTER_ID }
    });
  });

  // ── A.11-P3 publish 路由 ──────────────────────────────────────────────────
  const SHA = "9fceb02d0ae598e95dc970b74767f19372d61af8";
  const fakePublishResult: ChapterPublishResult = {
    chapter: { ...fakeChapter, gitRef: SHA, revision: 2 },
    version: {
      id: "00000000-0000-7000-8000-000000000300",
      tenantId: fakeTenant.id,
      projectId: PROJECT_ID,
      chapterId: CHAPTER_ID,
      gitRef: SHA,
      source: "author",
      note: null,
      createdByUserId: fakeUser.id,
      createdAt: TS
    },
    commitMessage: "[author] edit: 调整结尾"
  };
  const PUBLISH_BODY = JSON.stringify({
    chapter_revision: 1,
    draft_revision: 2,
    base_git_ref: null,
    commit_message: "[author] edit: 调整结尾",
    submit_for_review: false
  });
  const SAFETY_BLOCKED_TERMS = [
    {
      term: "风险词",
      severity: "critical" as const,
      category: "test",
      positions: [{ start: 2, end: 5 }]
    }
  ];
  const SAFETY_FAILURE_BODY = {
    error_code: "content_safety.blocked",
    params: { source: "commit", severity: "critical", blocked_terms_count: 1 },
    blocked_terms_truncated: false,
    blocked_terms: SAFETY_BLOCKED_TERMS
  };

  it("POST /chapters/{id}/publish 首次 → 201 ChapterVersionResource", async () => {
    const app = buildApp({
      chapter: { publish: () => Promise.resolve({ replayed: false, result: fakePublishResult }) }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/publish`, {
      method: "POST",
      headers: writeHeaders(`chapter.publish:${CHAPTER_ID}`),
      body: PUBLISH_BODY
    });
    expect(res.status).toBe(201);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      data: {
        sha: SHA,
        chapter_id: CHAPTER_ID,
        source: "author",
        message: "[author] edit: 调整结尾",
        author_user_id: fakeUser.id
      }
    });
  });

  it("POST /chapters/{id}/publish 重放命中 → 用首次快照 + status，不重跑业务", async () => {
    const snapshot = { sha: SHA, chapter_id: CHAPTER_ID, source: "author", message: "x" };
    const app = buildApp({
      chapter: {
        publish: () => Promise.resolve({ replayed: true, responseStatus: 201, responseBody: snapshot })
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/publish`, {
      method: "POST",
      headers: writeHeaders(`chapter.publish:${CHAPTER_ID}`),
      body: PUBLISH_BODY
    });
    expect(res.status).toBe(201);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ data: snapshot });
  });

  it("POST /chapters/{id}/publish 内容安全首次失败 → 422 专用高亮封套", async () => {
    const app = buildApp({
      chapter: {
        publish: () =>
          Promise.reject(
            new ContentSafetyDomainError("commit", {
              severity: "critical",
              blocked_terms_count: SAFETY_BLOCKED_TERMS.length,
              blocked_terms_truncated: false,
              blocked_terms: SAFETY_BLOCKED_TERMS
            })
          )
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/publish`, {
      method: "POST",
      headers: writeHeaders(`chapter.publish:${CHAPTER_ID}`),
      body: PUBLISH_BODY
    });
    expect(res.status).toBe(422);
    const body: unknown = await res.json();
    expect(body).toMatchObject(SAFETY_FAILURE_BODY);
    expect(body).not.toHaveProperty("data");
  });

  it("POST /chapters/{id}/publish 内容安全失败重放 → 原样返回冻结命中快照", async () => {
    const app = buildApp({
      chapter: {
        publish: () =>
          Promise.resolve({
            replayed: true,
            responseStatus: 422,
            responseBody: SAFETY_FAILURE_BODY
          })
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/publish`, {
      method: "POST",
      headers: writeHeaders(`chapter.publish:${CHAPTER_ID}`),
      body: PUBLISH_BODY
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject(SAFETY_FAILURE_BODY);
  });

  it("POST /chapters/{id}/publish 损坏的内容安全失败快照 → fail closed 500", async () => {
    const app = buildApp({
      chapter: {
        publish: () =>
          Promise.resolve({
            replayed: true,
            responseStatus: 422,
            responseBody: {
              error_code: "content_safety.blocked",
              params: { source: "commit", severity: "warning", blocked_terms_count: 1 },
              blocked_terms: SAFETY_BLOCKED_TERMS
            }
          })
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/publish`, {
      method: "POST",
      headers: writeHeaders(`chapter.publish:${CHAPTER_ID}`),
      body: PUBLISH_BODY
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error_code: "system.unknown", params: {} });
  });

  it.each(chapterConflictCases)(
    "POST /chapters/{id}/publish $code 失败终态重放 → 冻结 params/current 的错误封套",
    async ({ code, params, current }) => {
      const app = buildApp({
        chapter: {
          publish: () =>
            Promise.resolve({
              replayed: true,
              responseStatus: 409,
              responseBody: { error_code: code, params, current }
            })
        }
      });
      const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/publish`, {
        method: "POST",
        headers: writeHeaders(`chapter.publish:${CHAPTER_ID}`),
        body: PUBLISH_BODY
      });
      expect(res.status).toBe(409);
      const body: unknown = await res.json();
      expect(body).toMatchObject({ error_code: code, params, current });
      expect(body).not.toHaveProperty("data");
    }
  );

  it("POST /chapters/{id}/publish 旧 conflict replay 缺 current → fail closed 500", async () => {
    const app = buildApp({
      chapter: {
        publish: () =>
          Promise.resolve({
            replayed: true,
            responseStatus: 409,
            responseBody: {
              error_code: "chapter.git_ref_conflict",
              params: { chapter_id: CHAPTER_ID }
            }
          })
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/publish`, {
      method: "POST",
      headers: writeHeaders(`chapter.publish:${CHAPTER_ID}`),
      body: PUBLISH_BODY
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error_code: "system.unknown", params: {} });
  });

  it("POST /chapters/{id}/publish 缺 Idempotency-Key → request.idempotency_required（service 不被调）", async () => {
    const app = buildApp(); // publish 默认 reject：被调到即测试失败
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/publish`, {
      method: "POST",
      headers: writeHeaders(),
      body: PUBLISH_BODY
    });
    expect(res.status).toBe(400);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ error_code: "request.idempotency_required" });
  });

  it("POST /chapters/{id}/publish 幂等键 scope 与 chapter.publish 不一致 → 400", async () => {
    const app = buildApp();
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/publish`, {
      method: "POST",
      headers: writeHeaders(`chapter.create:${CHAPTER_ID}`),
      body: PUBLISH_BODY
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.invalid_idempotency_key" });
  });

  it("POST /chapters/{id}/publish 缺 X-CSRF-Token → 403", async () => {
    const app = buildApp();
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/publish`, {
      method: "POST",
      headers: { Cookie: "nm.session=good", "content-type": "application/json" },
      body: PUBLISH_BODY
    });
    expect(res.status).toBe(403);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ error_code: "auth.csrf_invalid" });
  });

  it.each(chapterConflictCases)(
    "POST /chapters/{id}/publish service 首次抛 $code → 409 + exact params/current",
    async ({ code, params, current }) => {
      const app = buildApp({
        chapter: {
          publish: () => Promise.reject(new ConflictDomainError(code, current, { params }))
        }
      });
      const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/publish`, {
        method: "POST",
        headers: writeHeaders(`chapter.publish:${CHAPTER_ID}`),
        body: PUBLISH_BODY
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error_code: code, params, current });
    }
  );

  it("POST /chapters/{id}/publish service 抛 gitea.unavailable → 503", async () => {
    const app = buildApp({
      chapter: {
        publish: () => Promise.reject(new DomainError("gitea.unavailable", { idempotencyFinal: false }))
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/publish`, {
      method: "POST",
      headers: writeHeaders(`chapter.publish:${CHAPTER_ID}`),
      body: PUBLISH_BODY
    });
    expect(res.status).toBe(503);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ error_code: "gitea.unavailable" });
  });

  // ── A.11-P5 revert 路由 ──────────────────────────────────────────────────
  const REVERT_SHA = "1111111111111111111111111111111111111111";
  const fakeRevertResult: ChapterPublishResult = {
    chapter: { ...fakeChapter, gitRef: REVERT_SHA, revision: 5 },
    version: { ...fakePublishResult.version, gitRef: REVERT_SHA, source: "revert" },
    commitMessage: "[author] revert: 恢复到初稿"
  };
  const REVERT_BODY = JSON.stringify({
    chapter_revision: 4,
    target_sha: SHA,
    commit_message: "[author] revert: 恢复到初稿",
    submit_for_review: false
  });

  it("POST /chapters/{id}/revert 首次 → 201 ChapterVersionResource（source=revert）", async () => {
    const app = buildApp({
      chapter: { revert: () => Promise.resolve({ replayed: false, result: fakeRevertResult }) }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/revert`, {
      method: "POST",
      headers: writeHeaders(`chapter.revert:${CHAPTER_ID}`),
      body: REVERT_BODY
    });
    expect(res.status).toBe(201);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      data: {
        sha: REVERT_SHA,
        chapter_id: CHAPTER_ID,
        source: "revert",
        message: "[author] revert: 恢复到初稿",
        author_user_id: fakeUser.id
      }
    });
  });

  it("POST /chapters/{id}/revert 重放命中 → 用首次快照 + status，不重跑业务", async () => {
    const snapshot = { sha: REVERT_SHA, chapter_id: CHAPTER_ID, source: "revert", message: "x" };
    const app = buildApp({
      chapter: {
        revert: () => Promise.resolve({ replayed: true, responseStatus: 201, responseBody: snapshot })
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/revert`, {
      method: "POST",
      headers: writeHeaders(`chapter.revert:${CHAPTER_ID}`),
      body: REVERT_BODY
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ data: snapshot });
  });

  it("POST /chapters/{id}/revert 失败终态重放 → 错误封套（顶层 error_code，非 data 包裹）", async () => {
    const params = { chapter_id: CHAPTER_ID, expected_revision: 4, actual_revision: 1 };
    const app = buildApp({
      chapter: {
        revert: () =>
          Promise.resolve({
            replayed: true,
            responseStatus: 409,
            responseBody: {
              error_code: "chapter.revision_conflict",
              params,
              current: chapterSummaryCurrent
            }
          })
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/revert`, {
      method: "POST",
      headers: writeHeaders(`chapter.revert:${CHAPTER_ID}`),
      body: REVERT_BODY
    });
    expect(res.status).toBe(409);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      error_code: "chapter.revision_conflict",
      params,
      current: chapterSummaryCurrent
    });
    expect(body).not.toHaveProperty("data");
  });

  it("POST /chapters/{id}/revert 缺 Idempotency-Key → request.idempotency_required（service 不被调）", async () => {
    const app = buildApp(); // revert 默认 reject：被调到即测试失败
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/revert`, {
      method: "POST",
      headers: writeHeaders(),
      body: REVERT_BODY
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.idempotency_required" });
  });

  it("POST /chapters/{id}/revert 幂等键 scope 与 chapter.revert 不一致 → 400", async () => {
    const app = buildApp();
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/revert`, {
      method: "POST",
      headers: writeHeaders(`chapter.publish:${CHAPTER_ID}`), // 用 publish scope → 与 chapter.revert 不符
      body: REVERT_BODY
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.invalid_idempotency_key" });
  });

  it("POST /chapters/{id}/revert 缺 X-CSRF-Token → 403", async () => {
    const app = buildApp();
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/revert`, {
      method: "POST",
      headers: { Cookie: "nm.session=good", "content-type": "application/json" },
      body: REVERT_BODY
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error_code: "auth.csrf_invalid" });
  });

  it("POST /chapters/{id}/revert service 抛 revision_conflict → 409", async () => {
    const params = { chapter_id: CHAPTER_ID, expected_revision: 4, actual_revision: 1 };
    const app = buildApp({
      chapter: {
        revert: () =>
          Promise.reject(
            new ConflictDomainError("chapter.revision_conflict", chapterSummaryCurrent, { params })
          )
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/revert`, {
      method: "POST",
      headers: writeHeaders(`chapter.revert:${CHAPTER_ID}`),
      body: REVERT_BODY
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error_code: "chapter.revision_conflict",
      params,
      current: chapterSummaryCurrent
    });
  });

  it("POST /chapters/{id}/revert service 抛 version_not_found → 404（目标 sha 不存在）", async () => {
    const app = buildApp({
      chapter: {
        revert: () =>
          Promise.reject(
            new DomainError("gitea.version_not_found", { params: { chapter_id: CHAPTER_ID, sha: SHA } })
          )
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/revert`, {
      method: "POST",
      headers: writeHeaders(`chapter.revert:${CHAPTER_ID}`),
      body: REVERT_BODY
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error_code: "gitea.version_not_found" });
  });

  it("POST /chapters/{id}/revert service 抛 gitea.unavailable → 503", async () => {
    const app = buildApp({
      chapter: {
        revert: () => Promise.reject(new DomainError("gitea.unavailable", { idempotencyFinal: false }))
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/revert`, {
      method: "POST",
      headers: writeHeaders(`chapter.revert:${CHAPTER_ID}`),
      body: REVERT_BODY
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error_code: "gitea.unavailable" });
  });

  // ── A.11-P4 版本读路由 ──────────────────────────────────────────────────────
  const SHA2 = "abcdef1234567890abcdef1234567890abcdef12";

  it("GET /chapters/{id}/versions → 200 列表 envelope（ChapterVersionResource[] + page meta）", async () => {
    const item: ChapterVersionListItem = {
      version: fakePublishResult.version,
      commitMessage: "[author] edit: m1"
    };
    const app = buildApp({
      chapter: { listVersions: () => Promise.resolve({ items: [item], nextCursor: "Y3Vyc29yLTE" }) }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/versions`, { headers: readHeaders });
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      data: [
        {
          sha: SHA,
          chapter_id: CHAPTER_ID,
          source: "author",
          message: "[author] edit: m1",
          author_user_id: fakeUser.id
        }
      ],
      page: { next_cursor: "Y3Vyc29yLTE", has_more: true }
    });
  });

  it("GET /chapters/{id}/versions?limit=80 → clamp 到 50（契约 §7.5 上限，不放宽到全局 100）", async () => {
    let seenLimit = 0;
    const app = buildApp({
      chapter: {
        listVersions: (_ctx, _chapterId, query) => {
          seenLimit = query.limit;
          return Promise.resolve({ items: [], nextCursor: null });
        }
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/versions?limit=80`, {
      headers: readHeaders
    });
    expect(res.status).toBe(200);
    expect(seenLimit).toBe(50); // 80 被 clamp 到版本列表上限 50，而非全局缺省 100
  });

  it("GET /chapters/{id}/versions service 抛 gitea.unavailable → 503", async () => {
    const app = buildApp({
      chapter: {
        listVersions: () => Promise.reject(new DomainError("gitea.unavailable", { idempotencyFinal: false }))
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/versions`, { headers: readHeaders });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error_code: "gitea.unavailable" });
  });

  it("GET /chapters/{id}/versions/{sha} → 200 ChapterVersionContentResource（含 content_markdown）", async () => {
    const content: ChapterVersionContent = {
      version: fakePublishResult.version,
      content: "第一章正文内容",
      commitMessage: "[author] edit: m1"
    };
    const app = buildApp({ chapter: { getVersion: () => Promise.resolve(content) } });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/versions/${SHA}`, { headers: readHeaders });
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      data: {
        sha: SHA,
        chapter_id: CHAPTER_ID,
        content_markdown: "第一章正文内容",
        message: "[author] edit: m1"
      }
    });
  });

  it("GET /chapters/{id}/versions/{sha} service 抛 version_not_found → 404", async () => {
    const app = buildApp({
      chapter: {
        getVersion: () =>
          Promise.reject(
            new DomainError("gitea.version_not_found", { params: { chapter_id: CHAPTER_ID, sha: SHA } })
          )
      }
    });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/versions/${SHA}`, { headers: readHeaders });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error_code: "gitea.version_not_found" });
  });

  it("GET /chapters/{id}/diff?base&head → 200 ChapterDiffResource", async () => {
    const diff: ChapterVersionDiff = {
      chapterId: CHAPTER_ID,
      baseSha: SHA,
      headSha: SHA2,
      diffUnified: "@@ -1 +1 @@\n-旧\n+新\n",
      addedLines: 1,
      removedLines: 1,
      truncated: false
    };
    const app = buildApp({ chapter: { diffVersions: () => Promise.resolve(diff) } });
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/diff?base=${SHA}&head=${SHA2}`, {
      headers: readHeaders
    });
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      data: {
        chapter_id: CHAPTER_ID,
        base_sha: SHA,
        head_sha: SHA2,
        stats: { added_lines: 1, removed_lines: 1 },
        diff_truncated: false
      }
    });
  });

  it("GET /chapters/{id}/diff 缺 head → 400 request.validation_failed（service 不被调）", async () => {
    const app = buildApp(); // diffVersions 默认 reject：被调到即测试失败
    const res = await app.request(`/api/v1/chapters/${CHAPTER_ID}/diff?base=${SHA}`, {
      headers: readHeaders
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.validation_failed" });
  });

  it.each([`diff?base=xx&head=${SHA}`, `diff?base=abcdefg&head=${SHA}`, "versions/abcdefg"])(
    "GET /chapters/{id}/%s 非法 git ref → 400（service 不被调）",
    async (path) => {
      const res = await buildApp().request(`/api/v1/chapters/${CHAPTER_ID}/${path}`, {
        headers: readHeaders
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error_code: "request.validation_failed" });
    }
  );

  // ── Rules 垂直切片 HTTP 边界 ────────────────────────────────────────────
  it("POST /projects/{id}/rules 首次 → 201，缺省 JSON 字段映射为空对象", async () => {
    const app = buildApp({
      rule: {
        createRule: (_ctx, _requestContext, command, opts) => {
          expect(command).toEqual({
            projectId: PROJECT_ID,
            chapterNumber: 1,
            detailedOutline: "主角发现粮仓账目异常",
            writingConstraints: {},
            hookDesign: {}
          });
          expect(opts.operationType).toBe("rule.create");
          return Promise.resolve({ replayed: false, result: fakeRule });
        }
      }
    });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/rules`, {
      method: "POST",
      headers: writeHeaders(`rule.create:${RULE_ID}`),
      body: JSON.stringify({ chapter_number: 1, detailed_outline: "主角发现粮仓账目异常" })
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      data: {
        id: RULE_ID,
        project_id: PROJECT_ID,
        volume_id: VOLUME_ID,
        chapter_number: 1,
        detailed_outline: fakeRule.detailedOutline,
        revision: 1
      }
    });
  });

  it("POST /projects/{id}/rules 的特殊 JSON 键完整进入 service 并出现在响应中", async () => {
    const special = { ["__proto__"]: { sentinel: 1 }, constructor: "规则" };
    const createRule = vi.fn<RuleService["createRule"]>((_ctx, _request, command) => {
      expect(JSON.stringify(command.writingConstraints)).toBe(JSON.stringify(special));
      return Promise.resolve({
        replayed: false,
        result: { ...fakeRule, writingConstraints: command.writingConstraints }
      });
    });
    const app = buildApp({ rule: { createRule } });
    const response = await app.request(`/api/v1/projects/${PROJECT_ID}/rules`, {
      method: "POST",
      headers: writeHeaders(`rule.create:${RULE_ID}`),
      body: JSON.stringify({ chapter_number: 1, detailed_outline: "", writing_constraints: special })
    });
    expect(response.status).toBe(201);
    expect(await response.text()).toContain(
      '"writing_constraints":{"__proto__":{"sentinel":1},"constructor":"规则"}'
    );
    expect(createRule).toHaveBeenCalledOnce();
  });

  it("POST /projects/{id}/rules volume_id=null 原样进入命令边界", async () => {
    const app = buildApp({
      rule: {
        createRule: (_ctx, _requestContext, command) => {
          expect(command.volumeId).toBeNull();
          return Promise.resolve({ replayed: false, result: fakeRule });
        }
      }
    });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/rules`, {
      method: "POST",
      headers: writeHeaders(`rule.create:${RULE_ID}`),
      body: JSON.stringify({
        chapter_number: 1,
        volume_id: null,
        detailed_outline: "",
        writing_constraints: {},
        hook_design: {}
      })
    });
    expect(res.status).toBe(201);
  });

  it("POST /projects/{id}/rules 缺 Idempotency-Key → idempotency_required，且 detailed_outline 允许空字符串", async () => {
    const app = buildApp();
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/rules`, {
      method: "POST",
      headers: writeHeaders(),
      body: JSON.stringify({ chapter_number: 1, detailed_outline: "" })
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.idempotency_required" });
  });

  it("#86 POST /projects/{id}/rules JSONB key 含 NUL → 400，且不进入 service/UoW", async () => {
    const createRule = vi.fn<RuleService["createRule"]>(() =>
      Promise.reject(new Error("NUL 应在 API schema 边界被拒绝"))
    );
    const app = buildApp({ rule: { createRule } });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/rules`, {
      method: "POST",
      headers: writeHeaders(`rule.create:${RULE_ID}`),
      body: JSON.stringify({
        chapter_number: 1,
        detailed_outline: "",
        writing_constraints: { ["坏\u0000键"]: true }
      })
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.validation_failed" });
    expect(createRule).not.toHaveBeenCalled();
  });

  it("POST /projects/{id}/rules 重放命中 → 复用首次 201 快照", async () => {
    const snapshot = {
      id: RULE_ID,
      project_id: PROJECT_ID,
      volume_id: VOLUME_ID,
      chapter_number: 1,
      detailed_outline: "首次快照",
      writing_constraints: {},
      hook_design: {},
      revision: 1
    };
    const app = buildApp({
      rule: {
        createRule: () => Promise.resolve({ replayed: true, responseStatus: 201, responseBody: snapshot })
      }
    });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/rules`, {
      method: "POST",
      headers: writeHeaders(`rule.create:${RULE_ID}`),
      body: JSON.stringify({ chapter_number: 1, detailed_outline: "重试请求" })
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ data: snapshot });
  });

  it.each([
    ["volume.not_found" as const, 404],
    ["rule.chapter_conflict" as const, 409]
  ])("POST /projects/{id}/rules service 抛 %s → %i", async (code, status) => {
    const app = buildApp({
      rule: {
        createRule: () => Promise.reject(new DomainError(code))
      }
    });
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/rules`, {
      method: "POST",
      headers: writeHeaders(`rule.create:${RULE_ID}`),
      body: JSON.stringify({ chapter_number: 1, detailed_outline: "" })
    });
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ error_code: code });
  });

  it("GET /projects/{id}/rules 解析 cursor 分页和两个业务过滤", async () => {
    const app = buildApp({
      rule: {
        listRules: (_ctx, projectId, query) => {
          expect(projectId).toBe(PROJECT_ID);
          expect(query).toEqual({
            limit: 7,
            cursor: "next_1",
            chapterNumber: 1,
            volumeId: VOLUME_ID
          });
          return Promise.resolve({ items: [fakeRule], nextCursor: "next_2" });
        }
      }
    });
    const res = await app.request(
      `/api/v1/projects/${PROJECT_ID}/rules?limit=7&cursor=next_1&chapter_number=1&volume_id=${VOLUME_ID}`,
      { headers: readHeaders }
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      data: [{ id: RULE_ID, volume_id: VOLUME_ID }],
      page: { cursor: "next_1", next_cursor: "next_2", limit: 7, has_more: true }
    });
  });

  it.each([
    ["1", 1],
    ["100000", 100_000]
  ])("#89 GET rules chapter_number=%s 合法并调用 RuleService", async (raw, expected) => {
    const listRules = vi.fn((_ctx, projectId, query) => {
      expect(projectId).toBe(PROJECT_ID);
      expect(query).toMatchObject({ limit: 20, chapterNumber: expected });
      return Promise.resolve({ items: [], nextCursor: null });
    });
    const app = buildApp({ rule: { listRules } });
    const res = await app.request(
      `/api/v1/projects/${PROJECT_ID}/rules?chapter_number=${encodeURIComponent(raw)}`,
      { headers: readHeaders }
    );
    expect(res.status).toBe(200);
    expect(listRules).toHaveBeenCalledOnce();
  });

  it.each([
    ["0x10", "十六进制"],
    ["1e3", "指数"],
    [" 12 ", "前后空白"],
    ["", "空串"],
    ["1.5", "小数"],
    ["0", "零"],
    ["-1", "负数"],
    ["+1", "正号"],
    ["9007199254740992", "超安全整数"],
    ["100001", "超字段上限"]
  ])("#89 GET rules chapter_number=%s（%s）→ 400 且不调用 RuleService", async (raw) => {
    const listRules = vi.fn(() => Promise.resolve({ items: [], nextCursor: null }));
    const app = buildApp({ rule: { listRules } });
    const res = await app.request(
      `/api/v1/projects/${PROJECT_ID}/rules?chapter_number=${encodeURIComponent(raw)}`,
      {
        headers: readHeaders
      }
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.validation_failed" });
    expect(listRules).not.toHaveBeenCalled();
  });

  it("GET /projects/{id}/rules volume_id 非 UUID → 400 request.validation_failed", async () => {
    const app = buildApp();
    const res = await app.request(`/api/v1/projects/${PROJECT_ID}/rules?volume_id=not-a-uuid`, {
      headers: readHeaders
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.validation_failed" });
  });

  it("PATCH /rules/{id} 无幂等头也可更新，且只映射可变字段", async () => {
    const updated = { ...fakeRule, detailedOutline: "新细纲", revision: 2 };
    const app = buildApp({
      rule: {
        patchRule: (_ctx, _requestContext, command) => {
          expect(command).toEqual({ ruleId: RULE_ID, revision: 1, detailedOutline: "新细纲" });
          return Promise.resolve(updated);
        }
      }
    });
    const res = await app.request(`/api/v1/rules/${RULE_ID}`, {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({ revision: 1, detailed_outline: "新细纲" })
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      data: { id: RULE_ID, detailed_outline: "新细纲", revision: 2 }
    });
  });

  it("#86 PATCH /rules/{id} detailed_outline 含 NUL → 400，且不进入 service", async () => {
    const patchRule = vi.fn<RuleService["patchRule"]>(() =>
      Promise.reject(new Error("NUL 应在 API schema 边界被拒绝"))
    );
    const app = buildApp({ rule: { patchRule } });
    const res = await app.request(`/api/v1/rules/${RULE_ID}`, {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({ revision: 1, detailed_outline: "坏\u0000细纲" })
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.validation_failed" });
    expect(patchRule).not.toHaveBeenCalled();
  });

  it("PATCH /rules/{id} revision 冲突 → 409 + 完整 RuleResource current", async () => {
    const current = {
      id: RULE_ID,
      project_id: PROJECT_ID,
      volume_id: VOLUME_ID,
      chapter_number: 1,
      detailed_outline: fakeRule.detailedOutline,
      writing_constraints: fakeRule.writingConstraints,
      hook_design: fakeRule.hookDesign,
      revision: 1
    };
    const app = buildApp({
      rule: {
        patchRule: () =>
          Promise.reject(
            new ConflictDomainError("rule.revision_conflict", current, {
              params: { rule_id: RULE_ID, expected_revision: 2, actual_revision: 1 }
            })
          )
      }
    });
    const res = await app.request(`/api/v1/rules/${RULE_ID}`, {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({ revision: 2 })
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error_code: "rule.revision_conflict",
      params: { rule_id: RULE_ID, expected_revision: 2, actual_revision: 1 },
      current
    });
  });

  it("PATCH /rules/{id} 非法 UUID → rule.not_found，params 使用 wire snake_case", async () => {
    const app = buildApp();
    const res = await app.request("/api/v1/rules/not-a-uuid", {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({ revision: 1 })
    });
    expect(res.status).toBe(404);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      error_code: "rule.not_found",
      params: { rule_id: "not-a-uuid" }
    });
    expect(body).not.toHaveProperty("params.ruleId");
  });

  it("PATCH /rules/{id} 禁止更改 volume_id/chapter_number", async () => {
    const app = buildApp();
    const res = await app.request(`/api/v1/rules/${RULE_ID}`, {
      method: "PATCH",
      headers: writeHeaders(),
      body: JSON.stringify({ revision: 1, volume_id: VOLUME_ID, chapter_number: 2 })
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error_code: "request.validation_failed" });
  });
});
