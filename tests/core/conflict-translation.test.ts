/**
 * translateRepositoryConflict 单测（#14）：把 repo 层 RepositoryConflictError 收敛翻译成 service facade
 * 的 DomainError。锁定三条分支——命中翻译（含 final/409/params）、码不匹配放行、非冲突异常放行——
 * 以及 conflictCode ≠ domainCode 的改写场景（revert §6.1）。纯逻辑、无 PG，走默认 vitest 配置。
 */
import { describe, expect, it } from "vitest";

import {
  DomainError,
  DraftRevisionConflictError,
  RepositoryConflictError,
  translateRepositoryConflict
} from "@narrative-maestro/core";

describe("translateRepositoryConflict", () => {
  it("命中冲突码 → 抛等价 DomainError（final + 409 + 透传 params）", () => {
    let caught: unknown;
    try {
      translateRepositoryConflict(
        new RepositoryConflictError("project.title_conflict", "项目标题在同租户下已存在"),
        "project.title_conflict",
        "project.title_conflict",
        { title: "夜航西行" }
      );
    } catch (err) {
      caught = err;
    }
    // 用 instanceof 收窄，避免 as 断言（typescript-coding-rules）。
    expect(caught).toBeInstanceOf(DomainError);
    if (!(caught instanceof DomainError)) throw new Error("期望抛出 DomainError");
    expect(caught.code).toBe("project.title_conflict");
    expect(caught.params).toEqual({ title: "夜航西行" });
    // 确定性业务冲突默认终态：同 key+hash replay 原 409、不占 key 重试。
    expect(caught.idempotencyFinal).toBe(true);
    expect(caught.httpStatus).toBe(409);
  });

  it("conflictCode ≠ domainCode：revert 把 git_ref_conflict 改写成 revision_conflict（§6.1 不外露）", () => {
    let caught: unknown;
    try {
      translateRepositoryConflict(
        new RepositoryConflictError("chapter.git_ref_conflict", "版本 git_ref 已登记"),
        "chapter.git_ref_conflict",
        "chapter.revision_conflict",
        { chapter_id: "ch_123" }
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DomainError);
    if (!(caught instanceof DomainError)) throw new Error("期望抛出 DomainError");
    // 对外只见 revision_conflict，绝不暴露内部 git_ref_conflict。
    expect(caught.code).toBe("chapter.revision_conflict");
    expect(caught.params).toEqual({ chapter_id: "ch_123" });
  });

  it("子类 DraftRevisionConflictError 也是 RepositoryConflictError：码匹配即翻译", () => {
    expect(() => {
      translateRepositoryConflict(
        new DraftRevisionConflictError(),
        "chapter.draft_revision_conflict",
        "chapter.draft_revision_conflict",
        { chapter_id: "ch_9" }
      );
    }).toThrow(DomainError);
  });

  it("冲突码不匹配 → 不翻译、返回 void（交调用点 throw err 原样上抛，绝不吞）", () => {
    // 是 RepositoryConflictError，但不是本站点预期的那一种码：helper 放行，不抛。
    expect(() => {
      translateRepositoryConflict(
        new RepositoryConflictError("chapter.number_conflict", "章节号冲突"),
        "project.title_conflict",
        "project.title_conflict",
        {}
      );
    }).not.toThrow();
  });

  it("非 RepositoryConflictError 异常 → 不翻译、返回 void（同样交调用点上抛）", () => {
    expect(() => {
      translateRepositoryConflict(
        new Error("connection reset"),
        "project.title_conflict",
        "project.title_conflict",
        {}
      );
    }).not.toThrow();
  });
});
