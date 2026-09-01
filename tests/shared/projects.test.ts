/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证项目的共享 schema、序列化与输入边界。
 */

/** Projects wire schema：守住配置 JSONB 的 16KB/20 层边界，并保持出站资源兼容。 */
import { describe, expect, it } from "vitest";

import {
  ProjectPatchRequestSchema,
  ProjectResourceSchema,
  ProjectSummarySchema
} from "@narrative-maestro/shared";

function nestedObject(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = { leaf: true };
  for (let level = 1; level < depth; level += 1) value = { nested: value };
  return value;
}

describe("Project 配置 JSONB wire 边界", () => {
  it("16KB UTF-8 JSON 边界逐字节生效，两个配置字段分别校验", () => {
    // JSON.stringify({text:""}) 固定开销 11 bytes；16373 个 ASCII 恰好总计 16384 bytes。
    const exact = { text: "a".repeat(16 * 1024 - 11) };
    const over = { text: "a".repeat(16 * 1024 - 10) };
    expect(ProjectPatchRequestSchema.safeParse({ model_preferences: exact }).success).toBe(true);
    expect(ProjectPatchRequestSchema.safeParse({ model_preferences: over }).success).toBe(false);
    expect(ProjectPatchRequestSchema.safeParse({ style_config: exact }).success).toBe(true);
    expect(ProjectPatchRequestSchema.safeParse({ style_config: over }).success).toBe(false);
  });

  it("按 UTF-8 字节而非 JS 字符数计量多字节文本", () => {
    expect(
      ProjectPatchRequestSchema.safeParse({ model_preferences: { text: "中".repeat(5_457) } }).success
    ).toBe(true);
    expect(
      ProjectPatchRequestSchema.safeParse({ model_preferences: { text: "中".repeat(5_458) } }).success
    ).toBe(false);
  });

  it("允许最多 20 层，拒绝 21 层、非有限数值和非 JSON 值", () => {
    expect(ProjectPatchRequestSchema.safeParse({ style_config: nestedObject(20) }).success).toBe(true);
    expect(ProjectPatchRequestSchema.safeParse({ style_config: nestedObject(21) }).success).toBe(false);
    expect(ProjectPatchRequestSchema.safeParse({ style_config: { score: Number.NaN } }).success).toBe(false);
    expect(ProjectPatchRequestSchema.safeParse({ style_config: { missing: undefined } }).success).toBe(false);
  });

  it("合法 ProjectResource 出站形状保持兼容", () => {
    expect(
      ProjectResourceSchema.safeParse({
        id: "00000000-0000-7000-8000-000000000100",
        title: "我的书",
        template_id: "xuanhuan",
        status: "INSPIRATION",
        guidance_level: "balanced",
        auto_advance: false,
        git_repo_ready: true,
        model_preferences: { model: "deepseek" },
        style_config: { pov: "limited" },
        monthly_cost_limit_microunits: 30_000_000,
        currency: "CNY",
        created_at: "2026-07-17T00:00:00.000Z",
        updated_at: "2026-07-17T00:00:00.000Z"
      }).success
    ).toBe(true);
  });

  it("ProjectSummary 只接受四个公开字段，拒绝服务端内部身份泄漏", () => {
    const summary = {
      id: "00000000-0000-7000-8000-000000000100",
      title: "我的书",
      status: "INSPIRATION",
      updated_at: "2026-07-17T00:00:00.000Z"
    } as const;
    expect(ProjectSummarySchema.safeParse(summary).success).toBe(true);
    expect(
      ProjectSummarySchema.safeParse({
        ...summary,
        tenant_id: "00000000-0000-7000-8000-000000000101"
      }).success
    ).toBe(false);
    expect(ProjectSummarySchema.safeParse({ ...summary, git_repo_path: "repos/internal" }).success).toBe(
      false
    );
  });
});
