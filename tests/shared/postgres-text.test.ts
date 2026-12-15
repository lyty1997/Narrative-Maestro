/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 PostgreSQL text/jsonb 入站边界会在持久化前拒绝 NUL。
 */

import { describe, expect, it } from "vitest";

import {
  ChapterCreateRequestSchema,
  ChapterGenerateRequestSchema,
  ChapterPublishRequestSchema,
  ChapterRevertRequestSchema,
  DraftPatchRequestSchema,
  PostgresTextSchema,
  ProjectCreateRequestSchema,
  ProjectPatchRequestSchema,
  RuleCreateRequestSchema,
  RulePatchRequestSchema
} from "@narrative-maestro/shared";

const UUID = "00000000-0000-7000-8000-000000000100";

describe("PostgreSQL text/jsonb wire 边界（#86）", () => {
  it("PostgresTextSchema 拒绝 NUL 和孤立代理项，保留换行、合法代理对和替换字符本身", () => {
    expect(PostgresTextSchema.safeParse("正常文本\n下一行").success).toBe(true);
    expect(PostgresTextSchema.safeParse("前\u0000后").success).toBe(false);
    expect(PostgresTextSchema.safeParse("前\ud800后").success).toBe(false);
    expect(PostgresTextSchema.parse("𠮷\ufffd")).toBe("𠮷\ufffd");
    expect(ProjectPatchRequestSchema.safeParse({ style_config: { ["\udfff"]: "配置" } }).success).toBe(false);
    expect(
      RulePatchRequestSchema.safeParse({ revision: 1, hook_design: { nested: ["\ud800"] } }).success
    ).toBe(false);
  });

  it("Project/Rule create 与 patch 的直接文本字段拒绝 NUL", () => {
    expect(
      ProjectCreateRequestSchema.safeParse({
        title: "坏\u0000标题",
        template_id: "xuanhuan",
        guidance_level: "balanced",
        auto_advance: false
      }).success
    ).toBe(false);
    expect(ProjectPatchRequestSchema.safeParse({ title: "坏\u0000标题" }).success).toBe(false);
    expect(
      RuleCreateRequestSchema.safeParse({ chapter_number: 1, detailed_outline: "坏\u0000细纲" }).success
    ).toBe(false);
    expect(RulePatchRequestSchema.safeParse({ revision: 1, detailed_outline: "坏\u0000细纲" }).success).toBe(
      false
    );
  });

  it("bounded JSON 递归拒绝所有层级的 NUL key、字符串值和数组字符串元素", () => {
    expect(
      ProjectPatchRequestSchema.safeParse({ model_preferences: { nested: { value: "坏\u0000值" } } }).success
    ).toBe(false);
    expect(ProjectPatchRequestSchema.safeParse({ style_config: { ["坏\u0000键"]: true } }).success).toBe(
      false
    );
    expect(
      RuleCreateRequestSchema.safeParse({
        chapter_number: 1,
        detailed_outline: "",
        writing_constraints: { nested: [{ value: "坏\u0000值" }] }
      }).success
    ).toBe(false);
    expect(
      RulePatchRequestSchema.safeParse({
        revision: 1,
        hook_design: { nested: { ["坏\u0000键"]: "value" } }
      }).success
    ).toBe(false);
  });

  it("同类审计覆盖 Chapter title、L2 草稿、模型名与 publish/revert 输入", () => {
    expect(ChapterCreateRequestSchema.safeParse({ chapter_number: 1, title: "坏\u0000标题" }).success).toBe(
      false
    );
    expect(
      DraftPatchRequestSchema.safeParse({
        draft_content_temp: "坏\u0000草稿",
        draft_revision: 1,
        chapter_revision: 1,
        base_git_ref: null,
        draft_session_id: UUID,
        client_updated_at: "2026-07-18T00:00:00.000Z"
      }).success
    ).toBe(false);
    expect(
      ChapterGenerateRequestSchema.safeParse({
        chapter_revision: 1,
        rule_id: UUID,
        rule_revision: 1,
        model_override: "坏\u0000模型"
      }).success
    ).toBe(false);
    expect(
      ChapterPublishRequestSchema.safeParse({
        chapter_revision: 1,
        draft_revision: 1,
        base_git_ref: null,
        commit_message: "坏\u0000消息",
        submit_for_review: false
      }).success
    ).toBe(false);
    expect(
      ChapterRevertRequestSchema.safeParse({
        chapter_revision: 1,
        target_sha: "deadbeef",
        commit_message: "坏\u0000消息",
        submit_for_review: false
      }).success
    ).toBe(false);
  });
});
