/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在受限堆的独立进程中验证宽大纲读取与序列化的完整性。
 */

import assert from "node:assert/strict";

import { Hono } from "hono";

import { buildOutlineTree } from "@narrative-maestro/core";
import type {
  ChapterService,
  OutlineRecord,
  OutlineTree,
  ProjectService,
  RuleService
} from "@narrative-maestro/core";
import { OutlineCreateRequestSchema } from "@narrative-maestro/shared";

import { outlineTreeToResponse } from "../../apps/api/src/lib/wire/outline-mapper.ts";
import { createProjectRoutes } from "../../apps/api/src/routes/projects.ts";
import type { AppEnv } from "../../apps/api/src/types.ts";
import { createUnexpectedOutlineService } from "./outline-service.ts";

const projectId = "00000000-0000-7000-8000-000000000100";
const tenantId = "00000000-0000-7000-8000-000000000010";
const timestamp = new Date("2026-06-14T00:00:00.000Z");
const metadataJson = JSON.stringify(Object.fromEntries(Array.from({ length: 3000 }, (_, i) => [`k${i}`, 0])));
const sampleMetadata: unknown = JSON.parse(metadataJson);
assert.equal(Buffer.byteLength(metadataJson), 28_891);
assert.equal(
  OutlineCreateRequestSchema.safeParse({
    node_type: "act",
    title: "节点",
    metadata: sampleMetadata
  }).success,
  true
);

function createTree(): OutlineTree {
  const rows: OutlineRecord[] = Array.from({ length: 400 }, (_, index) => ({
    id: `00000000-0000-7000-8000-${(index + 1).toString(16).padStart(12, "0")}`,
    tenantId,
    projectId,
    parentId: null,
    orderIndex: index,
    nodeType: "act",
    title: "节点",
    body: "",
    metadata: JSON.parse(metadataJson) as Record<string, unknown>,
    revision: 1,
    deletedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp
  }));
  return buildOutlineTree(projectId, tenantId, rows);
}

let tree: OutlineTree | undefined = createTree();
let response: Response;
if (process.argv[2] === "native") {
  // 固定同一份已映射数据，对照原生序列化与实际路由的内存行为。
  const data = outlineTreeToResponse(tree);
  response = new Response(JSON.stringify({ data, meta: {} }));
} else {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("tenantContext", { tenantId, userId: tenantId });
    c.set("requestContext", { requestId: projectId, traceId: projectId, startedAt: timestamp });
    await next();
  });
  app.route(
    "/api/v1/projects",
    createProjectRoutes({
      projectService: {} as ProjectService,
      chapterService: {} as ChapterService,
      ruleService: {} as RuleService,
      outlineService: {
        ...createUnexpectedOutlineService(),
        getTree: () => {
          assert.ok(tree);
          return Promise.resolve(tree);
        }
      }
    })
  );
  response = await app.request(`/api/v1/projects/${projectId}/outline`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /application\/json/u);
}

// 客户端在父进程解析响应，避免把客户端内存计入服务端的 256 MiB 堆预算。
tree = undefined;
const body = await response.text();
process.stdout.write(body);
