/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证幂等请求哈希的核心行为、类型契约与回归场景。
 */

/**
 * computeRequestHash 单元测试（§7.1）：纯函数，不连 PG。
 * 核心性质：确定性、对象字段顺序无关、数组顺序敏感、operationType 参与、嵌套规范化、输出 64 hex。
 */
import { describe, expect, it } from "vitest";

import { computeRequestHash } from "@narrative-maestro/core";
import { OPERATION_TYPES } from "@narrative-maestro/shared";

describe("computeRequestHash（§7.1）", () => {
  it("作者确认、留稿和采纳以目标、原件、依据和码点范围区分请求", () => {
    const input = {
      projectId: "p",
      materialId: "m",
      revision: 1,
      chapterId: "c",
      chapterRevision: 3,
      draftRevision: 2,
      gitRef: "x",
      candidateId: "w",
      action: "replace",
      source: { start: 0, end: 2 },
      target: { start: 1, end: 3 }
    };
    const operations = ["material.confirm", "material.version.create", "chapter.draft.adopt"] as const;
    const hashes = operations.map((operation) => computeRequestHash(operation, input));
    expect(new Set(hashes).size).toBe(operations.length);
    for (const change of [
      { projectId: "p2" },
      { materialId: "m2" },
      { revision: 2 },
      { chapterId: "c2" },
      { chapterRevision: 4 },
      { draftRevision: 3 },
      { gitRef: "y" },
      { candidateId: "w2" },
      { action: "insert" },
      { source: { start: 1, end: 2 } },
      { target: { start: 1, end: 4 } }
    ]) {
      for (const operation of operations) {
        expect(computeRequestHash(operation, { ...input, ...change })).not.toBe(
          computeRequestHash(operation, input)
        );
      }
    }
  });
  it("本机协作的不同动作、授权、依据和原文各自影响摘要", () => {
    const input = { grantId: "g", basisId: "b", kind: "draft", text: "线索\r\n " };
    const commands = OPERATION_TYPES.filter((name) => name.startsWith("cli."));
    expect(new Set(commands.map((name) => computeRequestHash(name, input))).size).toBe(commands.length);
    const hash = computeRequestHash("cli.contribution.create", input);
    for (const change of [
      { grantId: "g2" },
      { basisId: "b2" },
      { kind: "discussion" },
      { text: "线索\r\n" },
      { text: "线索\n " }
    ]) {
      expect(computeRequestHash("cli.contribution.create", { ...input, ...change })).not.toBe(hash);
    }
  });
  it("同 operationType + 同输入 → 同 hash（确定性）", () => {
    const a = computeRequestHash("project.create", { title: "x", templateId: "xuanhuan" });
    const b = computeRequestHash("project.create", { title: "x", templateId: "xuanhuan" });
    expect(a).toBe(b);
  });

  it("对象字段书写顺序不影响 hash（canonical 按 key 升序）", () => {
    const a = computeRequestHash("project.create", {
      title: "x",
      templateId: "xuanhuan",
      autoAdvance: false
    });
    const b = computeRequestHash("project.create", {
      autoAdvance: false,
      templateId: "xuanhuan",
      title: "x"
    });
    expect(a).toBe(b);
  });

  it("嵌套对象同样按 key 规范化", () => {
    const a = computeRequestHash("chapter.create", { meta: { a: 1, b: 2 }, n: 3 });
    const b = computeRequestHash("chapter.create", { n: 3, meta: { b: 2, a: 1 } });
    expect(a).toBe(b);
  });

  it("数组顺序是语义的一部分 → 不同顺序产出不同 hash", () => {
    const a = computeRequestHash("chapter.create", { tags: ["x", "y"] });
    const b = computeRequestHash("chapter.create", { tags: ["y", "x"] });
    expect(a).not.toBe(b);
  });

  it("operationType 参与 hash → 同输入不同操作产出不同 hash", () => {
    const input = { id: "1" };
    expect(computeRequestHash("project.create", input)).not.toBe(computeRequestHash("outline.create", input));
  });

  it("undefined 属性不参与（与缺省该属性等价）", () => {
    const a = computeRequestHash("project.create", { title: "x", volumeId: undefined });
    const b = computeRequestHash("project.create", { title: "x" });
    expect(a).toBe(b);
  });

  it("null 与缺省不等价（null 是显式值）", () => {
    const a = computeRequestHash("chapter.create", { ruleId: null });
    const b = computeRequestHash("chapter.create", {});
    expect(a).not.toBe(b);
  });

  it("锁定 0003 前 chapter.create 旧 hash，防兼容向量随 canonical 算法漂移", () => {
    const base = {
      projectId: "00000000-0000-7000-8000-000000000100",
      chapterNumber: 7,
      title: "旧哈希"
    };
    const volumeId = "00000000-0000-7000-8000-000000000150";
    const ruleId = "00000000-0000-7000-8000-000000000160";

    expect([
      computeRequestHash("chapter.create", base),
      computeRequestHash("chapter.create", { ...base, volumeId }),
      computeRequestHash("chapter.create", { ...base, ruleId })
    ]).toEqual([
      "57328ef3cbafa5411492fea4469f12fa4862b1f1973e60e8c729ad38220be973",
      "b9b0d5346bc570672f91d6dd65c6a33ee346673c3cdac2c011bffe08d987b3e7",
      "2ba765f2c9024bb8df2da087f13154debe0419288f55d6634868d95e42763558"
    ]);
  });

  it("输出为 64 位小写 hex（sha256）", () => {
    expect(computeRequestHash("project.create", { title: "x" })).toMatch(/^[0-9a-f]{64}$/);
  });
});
