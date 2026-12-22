/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证项目、章节与草稿状态的展示 golden 和未知状态只读语义。
 */

import { describe, expect, it } from "vitest";

import {
  presentChapterStatus,
  presentDraftStatus,
  presentProjectStatus
} from "../../apps/web/src/api/statuses.ts";

describe("base status presentation", () => {
  it.each([
    ["INSPIRATION", "灵感构思", "info"],
    ["OUTLINE", "大纲规划", "info"],
    ["RULES", "章节安排", "info"],
    ["KNOWLEDGE_GRAPH", "知识图谱", "progress"],
    ["WRITING", "章节创作", "progress"],
    ["COMPLETED", "已完成", "success"],
    ["ONBOARDING", "初始化中", "progress"],
    ["IMPORT_ANALYSIS", "导入分析", "progress"]
  ] as const)("project %s → %s", (status, label, tone) => {
    expect(presentProjectStatus(status)).toEqual({
      kind: "known",
      domain: "project",
      status,
      label,
      tone,
      actionAuthority: "feature"
    });
  });

  it.each([
    ["BACKLOG", "待创作", "neutral"],
    ["DRAFTING", "生成草稿", "progress"],
    ["REVIEWING", "审核中", "progress"],
    ["USER_REVIEW", "待作者审核", "warning"],
    ["APPROVED", "已通过", "success"],
    ["REVISING", "修订中", "warning"],
    ["BLOCKED", "已暂停生成", "danger"]
  ] as const)("chapter %s → %s", (status, label, tone) => {
    expect(presentChapterStatus(status)).toEqual({
      kind: "known",
      domain: "chapter",
      status,
      label,
      tone,
      actionAuthority: "feature"
    });
  });

  it.each([
    [null, "未在生成", "neutral"],
    ["streaming", "正在生成", "progress"],
    ["paused", "生成已暂停", "warning"],
    ["done", "生成完成", "success"]
  ] as const)("draft %s → %s", (status, label, tone) => {
    expect(presentDraftStatus(status)).toEqual({
      kind: "known",
      domain: "draft",
      status,
      label,
      tone,
      actionAuthority: "feature"
    });
  });

  it.each([
    [presentProjectStatus, "FUTURE_STAGE", "project", "阶段待确认"],
    [presentChapterStatus, { status: "APPROVED" }, "chapter", "未知章节状态"],
    [presentDraftStatus, undefined, "draft", "未知草稿状态"]
  ] as const)("未知 %s 状态进入零授权 fallback", (present, value, domain, label) => {
    const presentation = present(value);
    expect(presentation).toEqual({
      kind: "unknown",
      domain,
      label,
      tone: "neutral",
      actionAuthority: "none"
    });
    expect(presentation).not.toHaveProperty("actions");
    expect(presentation).not.toHaveProperty("canWrite");
  });
});
