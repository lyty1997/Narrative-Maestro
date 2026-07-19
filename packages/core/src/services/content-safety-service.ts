/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：加载内容安全策略并以 Aho-Corasick 自动机执行线性多模式扫描。
 */

import { readFileSync } from "node:fs";

import { parse as parseYaml } from "yaml";
import { z } from "zod";

import {
  CONTENT_SAFETY_SOURCES,
  ContentSafetyResultSchema,
  MAX_POSITIONS_PER_TERM,
  PostgresTextSchema
} from "@narrative-maestro/shared";
import type {
  ContentSafetyBlockedTerm,
  ContentSafetyPosition,
  ContentSafetyResult,
  ContentSafetySeverity,
  ContentSafetySource
} from "@narrative-maestro/shared";

import { ContentSafetyResultContractError } from "../errors.ts";

export { CONTENT_SAFETY_SOURCES } from "@narrative-maestro/shared";
export type {
  ContentSafetyBlockedTerm,
  ContentSafetyPosition,
  ContentSafetyResult,
  ContentSafetySeverity,
  ContentSafetySource
} from "@narrative-maestro/shared";

export interface ContentSafetyService {
  /** 扫描在 Promise 创建前同步完成；Promise 只保持既定 service 端口形状。 */
  check(text: string, source: ContentSafetySource): Promise<ContentSafetyResult>;
}

export interface ContentSafetyTermDefinition {
  readonly term: string;
  readonly severity: ContentSafetySeverity;
  readonly category: string;
}

const ContentSafetyTermSchema = z
  .object({
    term: PostgresTextSchema.min(1)
      .max(200)
      .refine((term) => term === term.trim(), {
        message: "term 首尾不得含空白"
      }),
    severity: z.enum(["critical", "warning"]),
    category: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-z][a-z0-9_]*$/)
  })
  .strict();

const ContentSafetyTermsSchema = z.array(ContentSafetyTermSchema).min(1).max(10_000);

const ContentSafetyPolicySchema = z
  .object({
    version: z.literal(1),
    terms: ContentSafetyTermsSchema
  })
  .strict();

interface AutomatonNode {
  readonly transitions: Map<string, number>;
  failure: number;
  readonly outputs: number[];
}

export class ContentSafetyConfigError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "ContentSafetyConfigError";
  }
}

export function parseContentSafetyResult(value: unknown): ContentSafetyResult {
  const parsed = ContentSafetyResultSchema.safeParse(value);
  if (!parsed.success) {
    throw new ContentSafetyResultContractError(parsed.error);
  }
  return parsed.data;
}

/** 默认策略与源码同属 core 包；使用 URL 避免依赖进程 cwd。 */
export const DEFAULT_CONTENT_SAFETY_POLICY_URL = new URL(
  "../../config/content-safety-terms.yaml",
  import.meta.url
);

function requireNode(nodes: readonly AutomatonNode[], index: number): AutomatonNode {
  const node = nodes[index];
  if (node === undefined) {
    throw new Error(`ContentSafety 自动机节点越界：${index}`);
  }
  return node;
}

function validateUniqueTerms(
  terms: readonly ContentSafetyTermDefinition[]
): readonly ContentSafetyTermDefinition[] {
  const seen = new Set<string>();
  for (const definition of terms) {
    if (seen.has(definition.term)) {
      throw new ContentSafetyConfigError(`内容安全策略存在重复 term：${definition.term}`);
    }
    seen.add(definition.term);
  }
  return terms.map((definition) => Object.freeze({ ...definition }));
}

function validateTermDefinitions(value: unknown): readonly ContentSafetyTermDefinition[] {
  const parsed = ContentSafetyTermsSchema.safeParse(value);
  if (!parsed.success) {
    throw new ContentSafetyConfigError(`内容安全词表不符合 schema：${z.prettifyError(parsed.error)}`);
  }
  return validateUniqueTerms(parsed.data);
}

export function parseContentSafetyPolicy(yamlText: string): readonly ContentSafetyTermDefinition[] {
  let raw: unknown;
  try {
    // 禁止 alias，避免启动配置被 YAML anchor 展开成超大对象；重复 key 也必须 fail-loud。
    raw = parseYaml(yamlText, { maxAliasCount: 0, uniqueKeys: true });
  } catch (err) {
    throw new ContentSafetyConfigError("内容安全 YAML 无法解析", err);
  }

  const parsed = ContentSafetyPolicySchema.safeParse(raw);
  if (!parsed.success) {
    throw new ContentSafetyConfigError(`内容安全策略不符合 schema：${z.prettifyError(parsed.error)}`);
  }
  return validateUniqueTerms(parsed.data.terms);
}

export function loadContentSafetyPolicy(
  file: string | URL = DEFAULT_CONTENT_SAFETY_POLICY_URL
): readonly ContentSafetyTermDefinition[] {
  let yamlText: string;
  try {
    yamlText = readFileSync(file, "utf8");
  } catch (err) {
    throw new ContentSafetyConfigError(`无法读取内容安全策略：${String(file)}`, err);
  }
  return parseContentSafetyPolicy(yamlText);
}

// ── 匹配前归一化（#98 对抗性规避防御，真相源见 docs/cross-cutting/content-safety.md §1）──
// 词表构建端与正文扫描端统一套用同一预处理后再进 Aho-Corasick，堵零宽插入 / 全角变体 / NFD 分解等规避：
//   ① 剥除零宽/不可见字符（仅在匹配副本上，绝不改存储正文）；
//   ② NFKC 归一化（折叠全角→半角、兼容变体，并对 starter+组合记号整体重组 NFD 分解形式）。
// 同形异码（homoglyph，如西里尔 а 冒充拉丁 a）归一化无法覆盖，留 Phase 2 映射表（见 §3）。
const ZERO_WIDTH_CHARS: ReadonlySet<string> = new Set(["​", "‌", "‍", "⁠", "﻿"]);
// 单码点是否 Unicode 组合记号（Mn/Mc/Me）：用于把 base + 组合记号合成一段整体 NFKC，才能重组 NFD 分解序列。
const COMBINING_MARK_PATTERN = /^\p{M}$/u;

// 扫描端归一化结果：归一化串 + 每个归一化 UTF-16 码元回指的源段原文 [start,end) 区间。
// 归一化会改变字符位置且非双射（合字展开 / 组合记号收缩），故按**源段**对齐映射——命中区间取首元 start、末元 end，
// 保证 positions 始终指回**归一化前的原文**、非空（end>start）、且覆盖被规避的对抗字符（供前端高亮，关系 F4/#19）。
interface NormalizedScan {
  readonly normalized: string;
  readonly unitOrigStart: readonly number[];
  readonly unitOrigEnd: readonly number[];
}

function normalizeTextForScan(text: string): NormalizedScan {
  // 有意按 Unicode 码点分解（需按码点随机访问 + slice 分段）；码点粒度正是内容安全所需（CJK/emoji 保持整体）。
  // eslint-disable-next-line @typescript-eslint/no-misused-spread -- 刻意码点分解，供段级归一化与偏移映射
  const codePoints = [...text];
  // 预计算各 code point 的原文起始 UTF-16 偏移（surrogate pair 占 2 码元）。
  const cpStart: number[] = [];
  let offset = 0;
  for (const cp of codePoints) {
    cpStart.push(offset);
    offset += cp.length;
  }

  let normalized = "";
  const unitOrigStart: number[] = [];
  const unitOrigEnd: number[] = [];

  let i = 0;
  while (i < codePoints.length) {
    const cp = codePoints[i];
    if (cp === undefined) break;
    const segStart = cpStart[i] ?? 0;
    if (ZERO_WIDTH_CHARS.has(cp)) {
      i += 1; // 剥除：不进归一化串，其原文跨度由相邻段的映射自然承接。
      continue;
    }
    // starter + 紧随的组合记号合成一段整体归一化（跨码点重组 NFD → 预组合字符）。
    let j = i + 1;
    while (j < codePoints.length) {
      const next = codePoints[j];
      if (next === undefined || !COMBINING_MARK_PATTERN.test(next)) break;
      j += 1;
    }
    const lastCp = codePoints[j - 1];
    const segEnd = (cpStart[j - 1] ?? 0) + (lastCp?.length ?? 0);
    const folded = codePoints.slice(i, j).join("").normalize("NFKC");
    // 按 UTF-16 码元逐个 push（folded.length 是码元数）：astral 折叠字符占 2 码元，for-of 按码点会少 push 一次。
    // eslint-disable-next-line @typescript-eslint/prefer-for-of -- 刻意按码元计数重复 push，循环体不索引取值
    for (let u = 0; u < folded.length; u += 1) {
      unitOrigStart.push(segStart);
      unitOrigEnd.push(segEnd);
    }
    normalized += folded;
    i = j;
  }

  return { normalized, unitOrigStart, unitOrigEnd };
}

// 词表侧只需归一化串（term 不报 positions）；复用同一归一化保证词表与正文口径**严格一致**（否则一侧漏归一化即漏匹配）。
function normalizeStringForMatch(text: string): string {
  return normalizeTextForScan(text).normalized;
}

class AhoCorasickMatcher {
  readonly #terms: readonly ContentSafetyTermDefinition[];
  // 每个 term 归一化后的 UTF-16 长度（scan 命中时从归一化 end 反推起点 nStart = end - 长度）。
  readonly #normalizedTermLengths: readonly number[];
  readonly #nodes: readonly AutomatonNode[];

  constructor(terms: readonly ContentSafetyTermDefinition[]) {
    // 工厂与 YAML 加载器共享同一 fail-loud 边界，禁止测试/替换装配误传空表后静默全量放行。
    this.#terms = validateTermDefinitions(terms);
    const normalizedTerms = this.#terms.map((definition) => {
      const normalized = normalizeStringForMatch(definition.term);
      if (normalized.length === 0) {
        // 归一化后为空（疑似纯零宽/不可见字符构成的 term）→ 空模式会在每个位置误命中，fail-loud 拒装配。
        throw new ContentSafetyConfigError(`内容安全 term 归一化后为空：${definition.term}`);
      }
      return normalized;
    });
    this.#normalizedTermLengths = normalizedTerms.map((term) => term.length);
    this.#nodes = this.#buildAutomaton(normalizedTerms);
  }

  #buildAutomaton(normalizedTerms: readonly string[]): readonly AutomatonNode[] {
    const nodes: AutomatonNode[] = [{ transitions: new Map(), failure: 0, outputs: [] }];

    for (const [termIndex, normalizedTerm] of normalizedTerms.entries()) {
      let state = 0;
      for (const symbol of normalizedTerm) {
        const node = requireNode(nodes, state);
        const existing = node.transitions.get(symbol);
        if (existing !== undefined) {
          state = existing;
          continue;
        }
        const next = nodes.length;
        nodes.push({ transitions: new Map(), failure: 0, outputs: [] });
        node.transitions.set(symbol, next);
        state = next;
      }
      requireNode(nodes, state).outputs.push(termIndex);
    }

    const queue: number[] = [];
    for (const child of requireNode(nodes, 0).transitions.values()) {
      queue.push(child);
    }

    // Array iterator 会继续读取遍历期间 push 的节点，保持 O(nodes) 且不使用 O(n) 的 shift()。
    for (const state of queue) {
      const node = requireNode(nodes, state);
      for (const [symbol, target] of node.transitions) {
        queue.push(target);
        let fallback = node.failure;
        while (fallback !== 0 && !requireNode(nodes, fallback).transitions.has(symbol)) {
          fallback = requireNode(nodes, fallback).failure;
        }
        const fallbackTarget = requireNode(nodes, fallback).transitions.get(symbol);
        const targetNode = requireNode(nodes, target);
        targetNode.failure = fallbackTarget ?? 0;
        targetNode.outputs.push(...requireNode(nodes, targetNode.failure).outputs);
      }
    }

    return nodes;
  }

  scan(text: string): ContentSafetyResult {
    // 匹配前归一化（#98）：正文与词表同口径预处理；命中位置经段对齐映射指回归一化前的原文。
    const { normalized, unitOrigStart, unitOrigEnd } = normalizeTextForScan(text);
    // #100：只为真正命中的 term 惰性分配 positions、收尾只遍历命中项——不再按全词表分配空数组 + 全表重扫。
    const matched = new Map<number, ContentSafetyPosition[]>();
    let state = 0;
    let utf16Offset = 0; // 归一化串内的 UTF-16 偏移

    for (const symbol of normalized) {
      while (state !== 0 && !requireNode(this.#nodes, state).transitions.has(symbol)) {
        state = requireNode(this.#nodes, state).failure;
      }
      state = requireNode(this.#nodes, state).transitions.get(symbol) ?? 0;
      const end = utf16Offset + symbol.length;
      for (const termIndex of requireNode(this.#nodes, state).outputs) {
        const normalizedLength = this.#normalizedTermLengths[termIndex];
        if (normalizedLength === undefined) {
          throw new Error(`ContentSafety 自动机输出索引越界：${termIndex}`);
        }
        // 归一化命中区间 [nStart, end) → 原文区间：取首码元 start + 末码元 end（段对齐），保证非空且覆盖对抗字符。
        const nStart = end - normalizedLength;
        const originalStart = unitOrigStart[nStart];
        const originalEnd = unitOrigEnd[end - 1];
        if (originalStart === undefined || originalEnd === undefined) {
          throw new Error(`ContentSafety 归一化偏移映射越界：[${nStart}, ${end})`);
        }
        let termPositions = matched.get(termIndex);
        if (termPositions === undefined) {
          termPositions = [];
          matched.set(termIndex, termPositions);
        }
        // F4（#19）：单 term 命中位置封顶——正文顺序前 MAX_POSITIONS_PER_TERM 处；扫描左→右保证按 end 升序，
        // 满额即停止收集偏移。term 仍标记为命中（不影响 ok / blocked_terms_count / severity），只截断高亮定位量，
        // 与 shared 侧 ContentSafetyPositionSchema 数组 .max 阈值严格一致（否则超限会被 parseContentSafetyResult 拒）。
        if (termPositions.length < MAX_POSITIONS_PER_TERM) {
          termPositions.push({ start: originalStart, end: originalEnd });
        }
      }
      utf16Offset = end;
    }

    if (matched.size === 0) {
      return { ok: true, blocked_terms: [] };
    }
    // 命中项按 termIndex（= 词表声明序）升序输出，稳定且不泄露扫描/Map 插入顺序。
    const blockedTerms: ContentSafetyBlockedTerm[] = [];
    for (const termIndex of [...matched.keys()].toSorted((left, right) => left - right)) {
      const definition = this.#terms[termIndex];
      const termPositions = matched.get(termIndex);
      if (definition === undefined || termPositions === undefined) {
        throw new Error(`ContentSafety 命中索引越界：${termIndex}`);
      }
      blockedTerms.push({ ...definition, positions: termPositions });
    }

    return { ok: false, blocked_terms: blockedTerms };
  }
}

export function createContentSafetyService(
  terms: readonly ContentSafetyTermDefinition[]
): ContentSafetyService {
  const matcher = new AhoCorasickMatcher(terms);
  return {
    check(text, source) {
      // source 当前只用于调用方审计；这里显式穷尽合法值，防 JS 调用绕过 TS 后写入未知事件来源。
      if (!CONTENT_SAFETY_SOURCES.includes(source)) {
        return Promise.reject(new TypeError(`未知内容安全来源：${source}`));
      }
      const result = matcher.scan(text);
      return Promise.resolve(result);
    }
  };
}

export function loadContentSafetyService(
  file: string | URL = DEFAULT_CONTENT_SAFETY_POLICY_URL
): ContentSafetyService {
  return createContentSafetyService(loadContentSafetyPolicy(file));
}
