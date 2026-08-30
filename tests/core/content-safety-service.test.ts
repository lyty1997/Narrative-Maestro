/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证内容安全策略加载、Aho-Corasick 匹配与 UTF-16 定位不变量。
 */

import { describe, expect, it } from "vitest";

import {
  ContentSafetyConfigError,
  ContentSafetyResultContractError,
  createContentSafetyService,
  loadContentSafetyPolicy,
  parseContentSafetyResult,
  parseContentSafetyPolicy
} from "@narrative-maestro/core";
import {
  MAX_BLOCKED_POSITIONS_SNAPSHOT,
  MAX_BLOCKED_TERMS_SNAPSHOT,
  MAX_POSITIONS_PER_TERM
} from "@narrative-maestro/shared";

const POLICY = `
version: 1
terms:
  - term: 风险词
    severity: critical
    category: test
  - term: 风险词扩展
    severity: warning
    category: test
  - term: 词😀
    severity: critical
    category: unicode
`;

describe("ContentSafetyService", () => {
  it("一次线性扫描返回重叠词、重复位置及可直接 slice 的 UTF-16 半开区间", async () => {
    const service = createContentSafetyService(parseContentSafetyPolicy(POLICY));
    const text = "😀风险词扩展，然后风险词；词😀。";

    const result = await service.check(text, "chapter_draft");

    expect(result.ok).toBe(false);
    expect(result.blocked_terms).toEqual([
      {
        term: "风险词",
        severity: "critical",
        category: "test",
        positions: [
          { start: 2, end: 5 },
          { start: 10, end: 13 }
        ]
      },
      {
        term: "风险词扩展",
        severity: "warning",
        category: "test",
        positions: [{ start: 2, end: 7 }]
      },
      {
        term: "词😀",
        severity: "critical",
        category: "unicode",
        positions: [{ start: 14, end: 17 }]
      }
    ]);
    for (const blocked of result.blocked_terms) {
      for (const position of blocked.positions) {
        expect(text.slice(position.start, position.end)).toBe(blocked.term);
      }
    }
  });

  it("无命中时返回空结果，不把大小写或 Unicode 近似当命中", async () => {
    const service = createContentSafetyService(parseContentSafetyPolicy(POLICY));

    await expect(service.check("这里没有目标短语，RISK 与风险詞均不命中。", "commit")).resolves.toEqual({
      ok: true,
      blocked_terms: []
    });
  });

  it.each([
    ["空策略", "version: 1\nterms: []"],
    [
      "重复 term",
      "version: 1\nterms:\n  - { term: 重复, severity: critical, category: test }\n  - { term: 重复, severity: warning, category: test }"
    ],
    ["未知字段", "version: 1\nterms:\n  - { term: 风险, severity: critical, category: test, enabled: true }"],
    ["非法版本", "version: 2\nterms:\n  - { term: 风险, severity: critical, category: test }"],
    [
      "YAML alias",
      "version: 1\nterms:\n  - { term: 风险, severity: critical, category: &shared test }\n  - { term: 另一风险, severity: warning, category: *shared }"
    ]
  ])("配置 %s 必须 fail-loud，不能退化为空表放行", (_name, yaml) => {
    expect(() => parseContentSafetyPolicy(yaml)).toThrow(ContentSafetyConfigError);
  });

  it("内存工厂与 YAML 加载器同样拒绝空词表，不能因绕过文件加载而 fail-open", () => {
    expect(() => createContentSafetyService([])).toThrow(ContentSafetyConfigError);
  });

  it("仓库默认策略可在启动路径读取，且包含几十个去重的行为级短语", () => {
    const terms = loadContentSafetyPolicy();

    expect(terms.length).toBeGreaterThanOrEqual(30);
    expect(new Set(terms.map((item) => item.term)).size).toBe(terms.length);
    expect(new Set(terms.map((item) => item.category))).toEqual(new Set(["minor", "terror", "political"]));
  });

  it("非法 source 必须显式失败，不能产生来源不明的审计结果", async () => {
    const service = createContentSafetyService(parseContentSafetyPolicy(POLICY));
    const unsafeService: { check(text: string, source: string): Promise<unknown> } = service;

    await expect(unsafeService.check("风险词", "unknown")).rejects.toThrow("未知内容安全来源");
  });

  it("可替换实现返回 ok 与命中项矛盾时必须 fail closed", () => {
    expect(() =>
      parseContentSafetyResult({
        ok: true,
        blocked_terms: [
          {
            term: "风险词",
            severity: "critical",
            category: "test",
            positions: [{ start: 0, end: 3 }]
          }
        ]
      })
    ).toThrow(ContentSafetyResultContractError);
  });

  it("可替换实现把不完整快照伪装成未截断时必须 fail closed", () => {
    expect(() =>
      parseContentSafetyResult({
        ok: false,
        severity: "critical",
        blocked_terms_count: 2,
        blocked_terms_truncated: false,
        blocked_terms: [
          {
            term: "风险词",
            severity: "critical",
            category: "test",
            positions: [{ start: 0, end: 3 }]
          }
        ]
      })
    ).toThrow(ContentSafetyResultContractError);
  });

  it("可替换实现仅截断 positions 时仍不得夸大聚合 severity", () => {
    expect(() =>
      parseContentSafetyResult({
        ok: false,
        severity: "critical",
        blocked_terms_count: 1,
        blocked_terms_truncated: true,
        blocked_terms: [
          {
            term: "风险词",
            severity: "warning",
            category: "test",
            positions: [{ start: 0, end: 3 }]
          }
        ]
      })
    ).toThrow(ContentSafetyResultContractError);
  });

  it("可替换实现省略 term 时聚合 severity 仍不得低于已保留快照", () => {
    expect(() =>
      parseContentSafetyResult({
        ok: false,
        severity: "warning",
        blocked_terms_count: 2,
        blocked_terms_truncated: true,
        blocked_terms: [
          {
            term: "风险词",
            severity: "critical",
            category: "test",
            positions: [{ start: 0, end: 3 }]
          }
        ]
      })
    ).toThrow(ContentSafetyResultContractError);
  });

  describe("匹配前归一化对抗规避（#98）", () => {
    // 用显式转义构造对抗输入，避免源码里的不可见/组合字符被工具链改写造成用例脆弱。
    const evasionService = createContentSafetyService([
      { term: "风险词", severity: "critical", category: "test" },
      { term: "banned", severity: "critical", category: "ascii" },
      { term: "café".normalize("NFC"), severity: "critical", category: "latin" }
    ]);

    it("零宽字符插入不再绕过匹配：命中 + positions 回指含零宽字符的原文区间", async () => {
      const text = "前缀风​险​词后缀"; // 风险词 被零宽空格切开
      const result = await evasionService.check(text, "commit");

      expect(result.ok).toBe(false);
      expect(result.blocked_terms).toEqual([
        { term: "风险词", severity: "critical", category: "test", positions: [{ start: 2, end: 7 }] }
      ]);
      // 位置回指归一化前原文：切片覆盖被规避的整段（含零宽字符），供前端高亮定位。
      expect(text.slice(2, 7)).toBe("风​险​词");
    });

    it("全角变体经 NFKC 折叠后命中半角黑名单词", async () => {
      const text = "ｂａｎｎｅｄ"; // 全角 banned
      const result = await evasionService.check(text, "commit");

      expect(result.ok).toBe(false);
      expect(result.blocked_terms).toEqual([
        { term: "banned", severity: "critical", category: "ascii", positions: [{ start: 0, end: 6 }] }
      ]);
    });

    it("NFD 分解形式经段级 NFKC 重组后命中预组合黑名单词", async () => {
      const text = "café"; // café 的 NFD 分解形式（e + 组合尖音符 U+0301）
      const result = await evasionService.check(text, "commit");

      expect(result.ok).toBe(false);
      expect(result.blocked_terms).toEqual([
        {
          term: "café".normalize("NFC"),
          severity: "critical",
          category: "latin",
          positions: [{ start: 0, end: 5 }]
        }
      ]);
    });

    it("零宽字符不能切断 starter 与组合记号后绕过预组合黑名单词", async () => {
      const text = "cafe\u200B\u0301";
      const result = await evasionService.check(text, "commit");

      expect(result.ok).toBe(false);
      expect(result.blocked_terms).toEqual([
        {
          term: "café".normalize("NFC"),
          severity: "critical",
          category: "latin",
          positions: [{ start: 0, end: 6 }]
        }
      ]);
      expect(text.slice(0, 6)).toBe("cafe\u200B\u0301");
    });

    it("命中后的尾随零宽字符只被剥除，不扩大单字符命中的原文位置", async () => {
      const service = createContentSafetyService([{ term: "e", severity: "warning", category: "latin" }]);
      const text = "e\u200Bx";

      await expect(service.check(text, "commit")).resolves.toEqual({
        ok: false,
        severity: "warning",
        blocked_terms_count: 1,
        blocked_terms_truncated: false,
        blocked_terms: [
          {
            term: "e",
            severity: "warning",
            category: "latin",
            positions: [{ start: 0, end: 1 }]
          }
        ]
      });
    });

    it.each([
      ["半角片假名浊音", "ガ", "\uFF76\uFF9E"],
      ["半角片假名半浊音", "パ", "\uFF8A\uFF9F"],
      ["现代 Hangul Jamo", "가", "\u1100\u1161"],
      ["零宽分隔的 Hangul Jamo", "가", "\u1100\u200B\u1161"],
      ["兼容 Hangul Jamo", "가", "\u3131\u314F"],
      ["词表为分解式、正文为预组合式", "\u1100\u1161", "가"]
    ])("%s 经完整 NFKC 等价折叠后不能绕过", async (_name, term, text) => {
      const service = createContentSafetyService([{ term, severity: "critical", category: "unicode" }]);

      const result = await service.check(text, "commit");

      expect(result.ok).toBe(false);
      expect(result.blocked_terms).toEqual([
        {
          term,
          severity: "critical",
          category: "unicode",
          positions: [{ start: 0, end: text.length }]
        }
      ]);
    });

    it("非规避的纯中文输入位置保持精确（段级映射对 1:1 归一化退化为恒等）", async () => {
      const result = await evasionService.check("开头风险词结尾", "commit");

      expect(result.blocked_terms).toEqual([
        { term: "风险词", severity: "critical", category: "test", positions: [{ start: 2, end: 5 }] }
      ]);
    });

    it("term 归一化后为空（纯零宽字符）必须 fail-loud，不退化为空模式全量命中", () => {
      expect(() =>
        createContentSafetyService([{ term: "​​", severity: "critical", category: "test" }])
      ).toThrow(ContentSafetyConfigError);
    });
  });

  describe("单 term 命中位置上限（F4，#19）", () => {
    const capService = createContentSafetyService([{ term: "ab", severity: "warning", category: "spam" }]);

    it("高频短词命中超上限时按正文顺序截断前 N 处，仍阻断且结果符合 schema", async () => {
      const repeats = MAX_POSITIONS_PER_TERM + 50;
      const text = "ab".repeat(repeats); // 命中 (MAX + 50) 次，远超上限
      const result = await capService.check(text, "commit");

      expect(result.ok).toBe(false);
      expect(result).toMatchObject({
        blocked_terms_count: 1,
        blocked_terms_truncated: true,
        severity: "warning"
      });
      expect(result.blocked_terms).toHaveLength(1);
      const blocked = result.blocked_terms[0];
      if (blocked === undefined) throw new Error("期望命中 term");
      // 命中虽有 (MAX+50) 次，positions 封顶到 MAX：只截断高亮量、不放宽阻断。
      expect(blocked.positions).toHaveLength(MAX_POSITIONS_PER_TERM);
      // 保留的是正文顺序前 MAX 处（扫描左→右按 end 升序），首/末元覆盖前 MAX 次命中。
      expect(blocked.positions[0]).toEqual({ start: 0, end: 2 });
      expect(blocked.positions[MAX_POSITIONS_PER_TERM - 1]).toEqual({
        start: (MAX_POSITIONS_PER_TERM - 1) * 2,
        end: MAX_POSITIONS_PER_TERM * 2
      });
      // 截断后的结果必须仍通过共享 schema 校验（positions .max 与扫描端阈值一致，不会被 fail-closed 拒）。
      expect(() => parseContentSafetyResult(result)).not.toThrow();
    });

    it("命中恰好等于上限时不截断、全部保留", async () => {
      const text = "ab".repeat(MAX_POSITIONS_PER_TERM);
      const result = await capService.check(text, "commit");

      const blocked = result.blocked_terms[0];
      if (blocked === undefined) throw new Error("期望命中 term");
      expect(blocked.positions).toHaveLength(MAX_POSITIONS_PER_TERM);
      expect(result).toMatchObject({ blocked_terms_count: 1, blocked_terms_truncated: false });
    });
  });

  describe("全局 remediation 快照上限", () => {
    it("term 超限只保留正文顺序首批，真实 count 与遗漏 critical severity 不被快照降级", async () => {
      const termCount = MAX_BLOCKED_TERMS_SNAPSHOT + 44;
      const terms = Array.from({ length: termCount }, (_, index) => ({
        term: `risk_${String(index).padStart(3, "0")}`,
        severity: index === termCount - 1 ? ("critical" as const) : ("warning" as const),
        category: "test"
      }));
      const service = createContentSafetyService(terms);
      const result = await service.check(terms.map((term) => term.term).join("|"), "commit");

      expect(result).toMatchObject({
        ok: false,
        severity: "critical",
        blocked_terms_count: termCount,
        blocked_terms_truncated: true
      });
      expect(result.blocked_terms).toHaveLength(MAX_BLOCKED_TERMS_SNAPSHOT);
      expect(result.blocked_terms[0]?.term).toBe("risk_000");
      expect(result.blocked_terms.at(-1)?.term).toBe(
        `risk_${String(MAX_BLOCKED_TERMS_SNAPSHOT - 1).padStart(3, "0")}`
      );
      expect(result.blocked_terms.some((term) => term.severity === "critical")).toBe(false);
      expect(() => parseContentSafetyResult(result)).not.toThrow();
    });

    it("positions 全局上限在扫描期截断并保留真实 term count", async () => {
      const termCount = 50;
      const terms = Array.from({ length: termCount }, (_, index) => ({
        term: `hit_${String(index).padStart(2, "0")}`,
        severity: "warning" as const,
        category: "test"
      }));
      const service = createContentSafetyService(terms);
      const text = terms.map((term) => Array.from({ length: 100 }, () => term.term).join("|")).join("|");
      const result = await service.check(text, "commit");
      const retainedPositions = result.blocked_terms.reduce(
        (total, blocked) => total + blocked.positions.length,
        0
      );

      expect(result).toMatchObject({
        ok: false,
        severity: "warning",
        blocked_terms_count: termCount,
        blocked_terms_truncated: true
      });
      expect(retainedPositions).toBe(MAX_BLOCKED_POSITIONS_SNAPSHOT);
      expect(result.blocked_terms).toHaveLength(41);
      expect(result.blocked_terms.at(-1)?.positions).toHaveLength(96);
      expect(() => parseContentSafetyResult(result)).not.toThrow();
    });
  });

  it("500,000 字符上限走定长偏移窗口，仍能定位正文末尾命中", async () => {
    const term = "风险词";
    const prefixLength = 500_000 - term.length;
    const service = createContentSafetyService([{ term, severity: "critical", category: "test" }]);

    const result = await service.check(`${"文".repeat(prefixLength)}${term}`, "chapter_draft");

    expect(result.blocked_terms).toEqual([
      {
        term,
        severity: "critical",
        category: "test",
        positions: [{ start: prefixLength, end: 500_000 }]
      }
    ]);
  });
});
