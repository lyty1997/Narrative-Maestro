/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：从公共出口核验 L2 草稿三列、丢弃确认和现有保存冲突的传输边界。
 */

import { describe, expect, it } from "vitest";

import {
  DraftConflictCurrentSchema,
  DraftDiscardRequestSchema,
  DraftDiscardResponseSchema,
  DraftPatchRequestSchema,
  DraftPatchResponseSchema,
  DraftResourceSchema,
  type DraftDiscardRequest,
  type DraftDiscardResponse,
  type DraftResource
} from "@narrative-maestro/shared";

const id = "018f0000-0000-7000-8000-000000000001";
const session = "018f0000-0000-7000-8000-000000000002";
const timestamp = "2026-12-01T05:04:03.001Z";
const saved = {
  chapter_id: id,
  draft_revision: 2,
  draft_content_temp: "未发布\n𠮷",
  draft_session_id: session,
  draft_updated_at: timestamp,
  has_unpublished_draft: true
} satisfies DraftResource;
const empty = {
  chapter_id: id,
  draft_revision: 1,
  draft_content_temp: null,
  draft_session_id: null,
  draft_updated_at: null,
  has_unpublished_draft: false
} satisfies DraftResource;
const request = { draft_revision: 2 } satisfies DraftDiscardRequest;
const response = {
  chapter_id: id,
  draft_revision: 3,
  discarded: true,
  has_unpublished_draft: false
} satisfies DraftDiscardResponse;

describe("#202 草稿读取和丢弃", () => {
  it("逐字保留正文、合法空串与规范无草稿，丢弃区分清理和 no-op", () => {
    for (const draft of [
      saved,
      { ...saved, draft_content_temp: "" },
      { ...saved, draft_content_temp: "文".repeat(500_000) },
      empty
    ]) {
      expect(DraftResourceSchema.parse(draft)).toEqual(draft);
    }
    expect(DraftDiscardRequestSchema.parse(request)).toEqual(request);
    for (const result of [response, { ...response, draft_revision: 2, discarded: false }]) {
      expect(DraftDiscardResponseSchema.parse(result)).toEqual(result);
    }
  });

  it("穷举 has、正文、会话和时间 16 种组合，只接受一致的两种", () => {
    for (let mask = 0; mask < 16; mask++) {
      expect(
        DraftResourceSchema.safeParse({
          ...saved,
          has_unpublished_draft: Boolean(mask & 8),
          draft_content_temp: mask & 4 ? "" : null,
          draft_session_id: mask & 2 ? session : null,
          draft_updated_at: mask & 1 ? timestamp : null
        }).success,
        "mask=" + String(mask)
      ).toBe(mask === 0 || mask === 15);
    }
  });

  it("所有字段必填，响应和请求均拒绝外来字段", () => {
    for (const [schema, fixture] of [
      [DraftResourceSchema, saved],
      [DraftResourceSchema, empty],
      [DraftDiscardRequestSchema, request],
      [DraftDiscardResponseSchema, response]
    ] as const) {
      for (const key of Object.keys(fixture)) {
        const entries = Object.entries(fixture).filter(([name]) => name !== key);
        expect(schema.safeParse(Object.fromEntries(entries)).success, key).toBe(false);
      }
      expect(schema.safeParse({ ...fixture, tenant_id: id }).success).toBe(false);
    }
    expect(DraftDiscardRequestSchema.safeParse({ ...request, draft_session_id: session }).success).toBe(
      false
    );
    expect(DraftDiscardResponseSchema.safeParse({ ...response, has_unpublished_draft: true }).success).toBe(
      false
    );
    expect(DraftDiscardResponseSchema.safeParse({ ...response, discarded: 1 }).success).toBe(false);
  });

  it("复用 UUID 格式、服务端时间和 PostgreSQL 文本约束", () => {
    for (const patch of [
      { chapter_id: "x" },
      { draft_session_id: "x" },
      { draft_updated_at: "2025-02-29T10:00:00Z" },
      { draft_content_temp: "x\u0000y" },
      { draft_content_temp: "\ud800" },
      { has_unpublished_draft: 1 }
    ]) {
      expect(DraftResourceSchema.safeParse({ ...saved, ...patch }).success).toBe(false);
    }
    expect(DraftDiscardResponseSchema.safeParse({ ...response, chapter_id: "x" }).success).toBe(false);
    // §1.5.1 的共享标量只限定格式，v7 位型由 ID 生成端负责。
    expect(
      DraftResourceSchema.safeParse({ ...saved, draft_session_id: session.replace("-7000-", "-4000-") })
        .success
    ).toBe(true);
  });

  it.each([0, -1, 1.5, 2_147_483_648, "1", null])("读取和丢弃拒绝非法版本 %s", (draft_revision) => {
    expect(DraftResourceSchema.safeParse({ ...empty, draft_revision }).success).toBe(false);
    expect(DraftDiscardRequestSchema.safeParse({ draft_revision }).success).toBe(false);
    expect(DraftDiscardResponseSchema.safeParse({ ...response, draft_revision }).success).toBe(false);
  });

  it("允许正整数上界，不能把合法的最后一个版本误判为损坏数据", () => {
    const draft_revision = 2_147_483_647;
    expect(DraftResourceSchema.parse({ ...saved, draft_revision }).draft_revision).toBe(draft_revision);
    expect(DraftDiscardRequestSchema.parse({ draft_revision })).toEqual({ draft_revision });
    expect(DraftDiscardResponseSchema.parse({ ...response, draft_revision }).draft_revision).toBe(
      draft_revision
    );
  });

  it("原 PATCH 保持写入上限，409 current 仍缺少 has，不能作为读取资源", () => {
    const patch = {
      draft_content_temp: "",
      draft_session_id: session,
      draft_revision: 1,
      client_updated_at: timestamp
    };
    expect(DraftPatchRequestSchema.parse(patch)).toEqual(patch);
    expect(
      DraftPatchRequestSchema.safeParse({ ...patch, draft_content_temp: "文".repeat(500_001) }).success
    ).toBe(false);
    expect(
      DraftPatchResponseSchema.parse({
        chapter_id: id,
        draft_revision: 2,
        draft_updated_at: timestamp,
        sync_status: "saved_to_l2"
      }).sync_status
    ).toBe("saved_to_l2");
    const current = DraftConflictCurrentSchema.parse(saved);
    expect(current).not.toHaveProperty("has_unpublished_draft");
    expect(DraftResourceSchema.safeParse(current).success).toBe(false);
  });
});
