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
  MAX_BLOCKED_POSITIONS_SNAPSHOT,
  MAX_BLOCKED_TERMS_SNAPSHOT,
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
  check(
    text: string,
    source: ContentSafetySource,
    options?: Readonly<{ readonly executionSignal?: AbortSignal }>
  ): Promise<ContentSafetyResult>;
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
const ZERO_WIDTH_CODE_POINTS: ReadonlySet<number> = new Set([0x200b, 0x200c, 0x200d, 0x2060, 0xfeff]);
const UNICODE_MARK_PATTERN = /^\p{M}$/u;
const MAX_BOUNDARY_INFO_CACHE_SIZE = 256;

type NormalizationBoundaryClass = "mark" | "hangul_l" | "hangul_v" | "hangul_t" | "other";

interface NormalizationBoundaryInfo {
  readonly first: NormalizationBoundaryClass;
  readonly penultimate: NormalizationBoundaryClass | null;
  readonly last: NormalizationBoundaryClass;
  readonly length: number;
}

const OTHER_BOUNDARY_INFO: NormalizationBoundaryInfo = {
  first: "other",
  penultimate: null,
  last: "other",
  length: 1
};

function isZeroWidthCodePoint(codePoint: number): boolean {
  return ZERO_WIDTH_CODE_POINTS.has(codePoint);
}

/**
 * ASCII、常用中日韩统一表意文字与 Hangul 音节在 NFKC 下保持自身不变。
 * 只对白名单外码点或含组合记号的源段调用 normalize，避免普通长正文逐字符制造临时串。
 */
function isKnownNfkcStableCodePoint(codePoint: number): boolean {
  return (
    codePoint <= 0x7f ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3)
  );
}

function classifyNormalizationBoundary(symbol: string, codePoint: number): NormalizationBoundaryClass {
  if (UNICODE_MARK_PATTERN.test(symbol)) return "mark";
  if (codePoint >= 0x1100 && codePoint <= 0x1112) return "hangul_l";
  if (codePoint >= 0x1161 && codePoint <= 0x1175) return "hangul_v";
  if (codePoint >= 0x11a8 && codePoint <= 0x11c2) return "hangul_t";
  return "other";
}

function analyzeDecomposedBoundary(
  symbol: string,
  codePoint: number,
  cache: Map<number, NormalizationBoundaryInfo>
): NormalizationBoundaryInfo {
  // ASCII / 统一表意文字不会在 NFKD 后跨边界组合。
  if (
    codePoint <= 0x7f ||
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
    (codePoint >= 0x4e00 && codePoint <= 0x9fff)
  ) {
    return OTHER_BOUNDARY_INFO;
  }

  // Hangul 预组合音节的 NFKD 尾部决定能否继续吸收 trailing Jamo T；直接计算，避免常见韩文逐字分解。
  if (codePoint >= 0xac00 && codePoint <= 0xd7a3) {
    const hasTrailingConsonant = (codePoint - 0xac00) % 28 !== 0;
    return hasTrailingConsonant
      ? { first: "hangul_l", penultimate: "hangul_v", last: "hangul_t", length: 3 }
      : { first: "hangul_l", penultimate: "hangul_l", last: "hangul_v", length: 2 };
  }

  const cached = cache.get(codePoint);
  if (cached !== undefined) return cached;

  const decomposed = symbol.normalize("NFKD");
  let first: NormalizationBoundaryClass | null = null;
  let penultimate: NormalizationBoundaryClass | null = null;
  let last: NormalizationBoundaryClass | null = null;
  let length = 0;
  for (const decomposedSymbol of decomposed) {
    const decomposedCodePoint = decomposedSymbol.codePointAt(0);
    if (decomposedCodePoint === undefined) {
      throw new Error("ContentSafety NFKD 分解产生空码点");
    }
    const current = classifyNormalizationBoundary(decomposedSymbol, decomposedCodePoint);
    first ??= current;
    penultimate = last;
    last = current;
    length += 1;
  }
  if (first === null || last === null || length === 0) {
    throw new Error(`ContentSafety NFKD 分解为空：U+${codePoint.toString(16)}`);
  }
  const info = { first, penultimate, last, length };
  if (cache.size < MAX_BOUNDARY_INFO_CACHE_SIZE) {
    cache.set(codePoint, info);
  }
  return info;
}

function normalizationCrossesBoundary(
  penultimate: NormalizationBoundaryClass | null,
  last: NormalizationBoundaryClass,
  next: NormalizationBoundaryInfo
): boolean {
  return (
    next.first === "mark" ||
    (last === "hangul_l" && next.first === "hangul_v") ||
    (penultimate === "hangul_l" && last === "hangul_v" && next.first === "hangul_t")
  );
}

function appendBoundaryTail(
  penultimate: NormalizationBoundaryClass | null,
  last: NormalizationBoundaryClass,
  next: NormalizationBoundaryInfo
): readonly [NormalizationBoundaryClass | null, NormalizationBoundaryClass] {
  return next.length === 1 ? [last, next.last] : [next.penultimate, next.last];
}

// 词表较短且不需要 positions：参考口径直接执行 strip-zero + whole NFKC。
function normalizeStringForMatch(text: string): string {
  let stripped = "";
  for (const symbol of text) {
    const codePoint = symbol.codePointAt(0);
    if (codePoint === undefined) {
      throw new Error("ContentSafety term 码点读取越界");
    }
    if (!isZeroWidthCodePoint(codePoint)) {
      stripped += symbol;
    }
  }
  return stripped.normalize("NFKC");
}

function countUnicodeSymbols(text: string): number {
  let count = 0;
  let offset = 0;
  while (offset < text.length) {
    const codePoint = text.codePointAt(offset);
    if (codePoint === undefined) {
      throw new Error(`ContentSafety 归一化 term 码点读取越界：${offset}`);
    }
    offset += codePoint > 0xffff ? 2 : 1;
    count += 1;
  }
  return count;
}

class AhoCorasickMatcher {
  readonly #terms: readonly ContentSafetyTermDefinition[];
  // 每个 term 归一化后的 Unicode symbol 数（scan 命中时从归一化 end 反推起点）。
  readonly #normalizedTermLengths: readonly number[];
  readonly #maxNormalizedTermLength: number;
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
    this.#normalizedTermLengths = normalizedTerms.map((term) => countUnicodeSymbols(term));
    this.#maxNormalizedTermLength = Math.max(...this.#normalizedTermLengths);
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

    for (const node of nodes) {
      node.outputs.sort((left, right) => left - right);
    }

    return nodes;
  }

  scan(text: string): ContentSafetyResult {
    // 只保留最长 term 覆盖范围内的偏移；空间随策略最大词长而非请求正文长度增长。
    const recentOrigStart = new Uint32Array(this.#maxNormalizedTermLength);
    const recentOrigEnd = new Uint32Array(this.#maxNormalizedTermLength);
    // 真实命中集合只保存 term index；remediation positions 另受 term/global 双上限，避免扫描期先构造巨型对象再截断。
    const matchedTermIndexes = new Set<number>();
    const snapshotPositions = new Map<number, ContentSafetyPosition[]>();
    const boundaryInfoCache = new Map<number, NormalizationBoundaryInfo>();
    let state = 0;
    let normalizedOffset = 0;
    let sourceOffset = 0;
    let retainedPositions = 0;
    let blockedTermsTruncated = false;
    let severity: ContentSafetySeverity = "warning";

    while (sourceOffset < text.length) {
      const segmentStart = sourceOffset;
      const firstCodePoint = text.codePointAt(sourceOffset);
      if (firstCodePoint === undefined) {
        throw new Error(`ContentSafety 原文码点读取越界：${sourceOffset}`);
      }
      const firstSymbol = String.fromCodePoint(firstCodePoint);
      sourceOffset += firstSymbol.length;
      if (isZeroWidthCodePoint(firstCodePoint)) {
        continue;
      }

      let segmentEnd = sourceOffset;
      let segmentText = firstSymbol;
      let requiresNormalization = !isKnownNfkcStableCodePoint(firstCodePoint);
      const firstBoundary = analyzeDecomposedBoundary(firstSymbol, firstCodePoint, boundaryInfoCache);
      let boundaryPenultimate = firstBoundary.penultimate;
      let boundaryLast = firstBoundary.last;

      // 零宽字符作为 pending gap：只有后面接组合记号时才纳入当前 segment 的原文跨度；若后面是新
      // starter，则只消费并剥除 gap，当前 symbol 的位置保持最小，跨 symbol 命中仍会自然覆盖中间 gap。
      let cursor = sourceOffset;
      while (cursor < text.length) {
        const nextCodePoint = text.codePointAt(cursor);
        if (nextCodePoint === undefined) {
          throw new Error(`ContentSafety 原文码点读取越界：${cursor}`);
        }
        const nextSymbol = String.fromCodePoint(nextCodePoint);
        if (isZeroWidthCodePoint(nextCodePoint)) {
          cursor += nextSymbol.length;
          continue;
        }
        const nextBoundary = analyzeDecomposedBoundary(nextSymbol, nextCodePoint, boundaryInfoCache);
        if (!normalizationCrossesBoundary(boundaryPenultimate, boundaryLast, nextBoundary)) {
          break;
        }
        segmentText += nextSymbol;
        cursor += nextSymbol.length;
        segmentEnd = cursor;
        requiresNormalization = true;
        [boundaryPenultimate, boundaryLast] = appendBoundaryTail(
          boundaryPenultimate,
          boundaryLast,
          nextBoundary
        );
      }
      sourceOffset = cursor;

      const normalizedSegment = requiresNormalization ? segmentText.normalize("NFKC") : segmentText;
      for (const symbol of normalizedSegment) {
        const recentSlot = normalizedOffset % this.#maxNormalizedTermLength;
        recentOrigStart[recentSlot] = segmentStart;
        recentOrigEnd[recentSlot] = segmentEnd;

        while (state !== 0 && !requireNode(this.#nodes, state).transitions.has(symbol)) {
          state = requireNode(this.#nodes, state).failure;
        }
        state = requireNode(this.#nodes, state).transitions.get(symbol) ?? 0;
        const normalizedEnd = normalizedOffset + 1;
        for (const termIndex of requireNode(this.#nodes, state).outputs) {
          const definition = this.#terms[termIndex];
          const normalizedLength = this.#normalizedTermLengths[termIndex];
          if (definition === undefined || normalizedLength === undefined) {
            throw new Error(`ContentSafety 自动机输出索引越界：${termIndex}`);
          }
          const normalizedStart = normalizedEnd - normalizedLength;
          const startSlot = normalizedStart % this.#maxNormalizedTermLength;
          const endSlot = (normalizedEnd - 1) % this.#maxNormalizedTermLength;
          const originalStart = recentOrigStart[startSlot];
          const originalEnd = recentOrigEnd[endSlot];
          if (originalStart === undefined || originalEnd === undefined) {
            throw new Error(`ContentSafety 归一化偏移窗口越界：[${normalizedStart}, ${normalizedEnd})`);
          }
          matchedTermIndexes.add(termIndex);
          if (definition.severity === "critical") severity = "critical";

          let termPositions = snapshotPositions.get(termIndex);
          if (termPositions === undefined) {
            if (
              snapshotPositions.size >= MAX_BLOCKED_TERMS_SNAPSHOT ||
              retainedPositions >= MAX_BLOCKED_POSITIONS_SNAPSHOT
            ) {
              blockedTermsTruncated = true;
              continue;
            }
            termPositions = [];
            snapshotPositions.set(termIndex, termPositions);
          }
          if (
            termPositions.length >= MAX_POSITIONS_PER_TERM ||
            retainedPositions >= MAX_BLOCKED_POSITIONS_SNAPSHOT
          ) {
            blockedTermsTruncated = true;
            continue;
          }
          termPositions.push({ start: originalStart, end: originalEnd });
          retainedPositions += 1;
        }
        normalizedOffset = normalizedEnd;
      }
    }

    if (matchedTermIndexes.size === 0) {
      return { ok: true, blocked_terms: [] };
    }
    // Map 插入序就是首次正文命中序（end 升序，同一 automaton output 按词表序），保持稳定导航。
    const blockedTerms: ContentSafetyBlockedTerm[] = [];
    for (const [termIndex, termPositions] of snapshotPositions) {
      const definition = this.#terms[termIndex];
      if (definition === undefined) {
        throw new Error(`ContentSafety 命中索引越界：${termIndex}`);
      }
      blockedTerms.push({ ...definition, positions: termPositions });
    }

    return {
      ok: false,
      severity,
      blocked_terms_count: matchedTermIndexes.size,
      blocked_terms_truncated: blockedTermsTruncated,
      blocked_terms: blockedTerms
    };
  }
}

export function createContentSafetyService(
  terms: readonly ContentSafetyTermDefinition[]
): ContentSafetyService {
  const matcher = new AhoCorasickMatcher(terms);
  return {
    check(text, source, options) {
      options?.executionSignal?.throwIfAborted();
      // source 当前只用于调用方审计；这里显式穷尽合法值，防 JS 调用绕过 TS 后写入未知事件来源。
      if (!CONTENT_SAFETY_SOURCES.includes(source)) {
        return Promise.reject(new TypeError(`未知内容安全来源：${source}`));
      }
      const result = matcher.scan(text);
      options?.executionSignal?.throwIfAborted();
      return Promise.resolve(result);
    }
  };
}

export function loadContentSafetyService(
  file: string | URL = DEFAULT_CONTENT_SAFETY_POLICY_URL
): ContentSafetyService {
  return createContentSafetyService(loadContentSafetyPolicy(file));
}
