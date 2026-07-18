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

class AhoCorasickMatcher {
  readonly #terms: readonly ContentSafetyTermDefinition[];
  readonly #nodes: readonly AutomatonNode[];

  constructor(terms: readonly ContentSafetyTermDefinition[]) {
    // 工厂与 YAML 加载器共享同一 fail-loud 边界，禁止测试/替换装配误传空表后静默全量放行。
    this.#terms = validateTermDefinitions(terms);
    this.#nodes = this.#buildAutomaton();
  }

  #buildAutomaton(): readonly AutomatonNode[] {
    const nodes: AutomatonNode[] = [{ transitions: new Map(), failure: 0, outputs: [] }];

    for (const [termIndex, definition] of this.#terms.entries()) {
      let state = 0;
      for (const symbol of definition.term) {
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
    const positions = this.#terms.map((): ContentSafetyPosition[] => []);
    let state = 0;
    let utf16Offset = 0;

    for (const symbol of text) {
      while (state !== 0 && !requireNode(this.#nodes, state).transitions.has(symbol)) {
        state = requireNode(this.#nodes, state).failure;
      }
      state = requireNode(this.#nodes, state).transitions.get(symbol) ?? 0;
      const end = utf16Offset + symbol.length;
      for (const termIndex of requireNode(this.#nodes, state).outputs) {
        const definition = this.#terms[termIndex];
        const termPositions = positions[termIndex];
        if (definition === undefined || termPositions === undefined) {
          throw new Error(`ContentSafety 自动机输出索引越界：${termIndex}`);
        }
        termPositions.push({ start: end - definition.term.length, end });
      }
      utf16Offset = end;
    }

    const blockedTerms: ContentSafetyBlockedTerm[] = [];
    for (const [termIndex, definition] of this.#terms.entries()) {
      const termPositions = positions[termIndex];
      if (termPositions === undefined || termPositions.length === 0) {
        continue;
      }
      blockedTerms.push({ ...definition, positions: termPositions });
    }

    return { ok: blockedTerms.length === 0, blocked_terms: blockedTerms };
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
