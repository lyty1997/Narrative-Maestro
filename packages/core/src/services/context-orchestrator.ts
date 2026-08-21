/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现 Writer M1 的确定性上下文装配、预算裁剪与来源快照契约。
 */

import { createUuidV7 } from "@narrative-maestro/shared";
import type { LlmMessage, TaskKind, UUIDv7 } from "@narrative-maestro/shared";

import type { ChapterId, ProjectId, RuleId, TenantContext, VolumeId } from "../context.ts";
import type { ChapterRecord, ProjectRecord, RuleRecord, VolumeRecord } from "../domain/records.ts";
import { ConflictDomainError, DomainError } from "../errors.ts";
import { canonicalJson } from "./json-semantics.ts";
import { sha256Hex } from "./content-hash.ts";

const WRITER_TEMPLATE_VERSION = "writer-m1-v1";
const MESSAGE_OVERHEAD_TOKENS = 4;
const CONVERSATION_OVERHEAD_TOKENS = 2;

const WRITER_SYSTEM_PROMPT = [
  "你是 Narrative Maestro 的 Writer。",
  "严格依据提供的章节细纲与真实上下文创作，不补造未提供的设定、角色状态或剧情事实。",
  "只输出章节正文，不输出分析过程、上下文复述或运行元数据。"
].join("\n");

export type ContextAgent = "writer" | "reviewer" | "director" | "graphbuilder" | "stylist";

export type ContextItemKind =
  | "volume_goal"
  | "chapter_detailed_outline"
  | "related_plotlines"
  | "character_states"
  | "world_rules"
  | "recent_chapters"
  | "current_arc_summary"
  | "foreshadowing_states"
  | `extension:${string}`;

export type ContextSegment = "stable_prefix" | "semi_stable" | "dynamic_suffix";

export type ContextSourceRef =
  | { readonly kind: "volume"; readonly volumeId: VolumeId }
  | { readonly kind: "rule"; readonly ruleId: RuleId; readonly revision: number }
  | {
      readonly kind: "chapter_git";
      readonly chapterId: ChapterId;
      readonly gitRef: string;
    };

export interface ContextItem {
  readonly kind: ContextItemKind;
  readonly segment: ContextSegment;
  readonly required: boolean;
  readonly sourceRefs: readonly ContextSourceRef[];
  readonly renderedContent: string;
}

export interface ContextUnavailableItem {
  readonly kind: ContextItemKind;
  readonly reason: "not_applicable" | "not_persisted" | "missing_source";
}

export interface AssembleRequest {
  readonly projectId: ProjectId;
  readonly agent: ContextAgent;
  readonly taskKind: TaskKind;
  readonly chapterId?: ChapterId;
  readonly ruleId?: RuleId;
  readonly ruleRevision?: number;
  readonly inputBudgetTokens: number;
  readonly taskId?: UUIDv7;
}

export interface AssembledContext {
  readonly messages: readonly LlmMessage[];
  readonly baseline: { readonly items: readonly ContextItem[] };
  readonly extensions: { readonly items: readonly ContextItem[] };
  readonly metadata: {
    readonly taskId: UUIDv7;
    readonly inputBudgetTokens: number;
    readonly sourceSnapshot: {
      readonly chapterRevision: number;
      readonly ruleRevision: number;
      readonly baseGitRef: string | null;
    };
    readonly totalTokensUsed: number;
    readonly itemsIncluded: readonly string[];
    readonly itemsDropped: readonly string[];
    readonly itemsUnavailable: readonly ContextUnavailableItem[];
    readonly degradationLevel: 0;
    readonly assemblyFingerprint: string;
    readonly stablePrefixHash: string;
    readonly dynamicSuffixHash: string;
    readonly cacheEligibleTokensEstimate: number;
  };
}

/** 已按目标 git ref 读取的最近章节；端口不得返回动态 trace/timestamp。 */
export interface WriterRecentChapterSource {
  readonly chapterId: ChapterId;
  readonly projectId: ProjectId;
  readonly volumeId: VolumeId;
  readonly chapterNumber: number;
  readonly title: string;
  readonly gitRef: string;
  readonly content: string;
}

/**
 * 一次 Writer 装配所需的真实来源快照。
 *
 * 生产适配器必须把调用参数 ctx 传给 withTenantTransaction 后读取 PG，再按每个 recent chapter 的 gitRef
 * 读取 Gitea；不得用请求级闭包或全局变量保存租户。任何 Gitea 失败都应以稳定错误抛出，不能改成空正文。
 * 纯装配内核只依赖本端口，不 import DB/Gitea client。
 */
export interface WriterContextSources {
  readonly project: ProjectRecord | null;
  readonly chapter: ChapterRecord | null;
  readonly rule: RuleRecord | null;
  readonly volume: VolumeRecord | null;
  readonly recentChapters: readonly WriterRecentChapterSource[];
}

export interface ContextAssemblyOptions {
  /** 任务执行层取消；浏览器 SSE detach 不得传入。 */
  readonly executionSignal?: AbortSignal;
  /** Context source 内 tenant transaction 的局部语句上限。 */
  readonly statementTimeoutMs?: number;
}

export interface ContextSourcePort {
  loadWriterContext(
    ctx: TenantContext,
    input: {
      readonly projectId: ProjectId;
      readonly chapterId: ChapterId;
      readonly ruleId: RuleId;
      readonly ruleRevision: number;
    },
    options?: Readonly<ContextAssemblyOptions>
  ): Promise<WriterContextSources>;
}

export interface ContextOrchestrator {
  assemble(
    ctx: TenantContext,
    request: Readonly<AssembleRequest>,
    options?: Readonly<ContextAssemblyOptions>
  ): Promise<AssembledContext>;
}

export interface ContextOrchestratorDeps {
  readonly source: ContextSourcePort;
  readonly toRuleConflictCurrent: (rule: Readonly<RuleRecord>) => unknown;
  readonly createTaskId?: () => UUIDv7;
}

export class BudgetExceededError extends Error {
  readonly code = "llm.budget_exceeded" as const;

  constructor(
    readonly inputBudgetTokens: number,
    readonly requiredTokens: number
  ) {
    super(
      `Writer 必须上下文超过输入预算：required=${String(requiredTokens)}, budget=${String(inputBudgetTokens)}`
    );
    this.name = "BudgetExceededError";
  }
}

/** 注入端口返回了互相矛盾的来源；这是 adapter 缺陷，必须 fail-loud。 */
export class ContextSourceContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextSourceContractError";
  }
}

/** M1 只开放 Writer 模板；其余已确认的 Phase 1 模板由后续叶子逐项接入。 */
export class UnsupportedContextAssemblyError extends Error {
  constructor(agent: ContextAgent, taskKind: TaskKind) {
    super(`M1 Context Orchestrator 尚不支持 ${agent}/${taskKind}`);
    this.name = "UnsupportedContextAssemblyError";
  }
}

function normalizeText(value: string): string {
  return value.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
}

function nonemptyJsonObject(value: Readonly<Record<string, unknown>>): boolean {
  return canonicalJson(value) !== "{}";
}

function renderJsonObject(value: Readonly<Record<string, unknown>>): string {
  const canonical = canonicalJson(value);
  return JSON.stringify(JSON.parse(canonical), null, 2);
}

/** 简单、稳定且与 provider tokenizer 无关的 M1 估算：UTF-8 每 4 byte 计 1 token，加固定消息开销。 */
export function estimateLlmMessagesTokens(messages: readonly LlmMessage[]): number {
  return (
    CONVERSATION_OVERHEAD_TOKENS +
    messages.reduce(
      (total, message) =>
        total +
        MESSAGE_OVERHEAD_TOKENS +
        Math.max(1, Math.ceil(Buffer.byteLength(message.content, "utf8") / 4)),
      0
    )
  );
}

function requireString(value: string | undefined, field: "chapter_id" | "rule_id"): string {
  if (value === undefined || value.length === 0) {
    throw new DomainError("request.validation_failed", { params: { field } });
  }
  return value;
}

function requireRuleRevision(value: number | undefined): number {
  if (value === undefined || !Number.isSafeInteger(value) || value < 1) {
    throw new DomainError("request.validation_failed", { params: { field: "rule_revision" } });
  }
  return value;
}

function requireInputBudget(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new DomainError("request.validation_failed", { params: { field: "input_budget_tokens" } });
  }
}

function volumeGoalContent(volume: Readonly<VolumeRecord>): string | null {
  const fields = [
    ["目标", normalizeText(volume.goal)],
    ["冲突", normalizeText(volume.conflict)],
    ["高潮", normalizeText(volume.climax)],
    ["章末钩子", normalizeText(volume.hook)]
  ] as const;
  const present = fields.filter((entry) => entry[1].length > 0);
  if (present.length === 0) return null;
  return ["## 当前卷目标", ...present.map(([label, value]) => `- ${label}：${value}`)].join("\n");
}

function outlineItem(rule: Readonly<RuleRecord>, detailedOutline: string): ContextItem {
  return {
    kind: "chapter_detailed_outline",
    segment: "dynamic_suffix",
    required: true,
    sourceRefs: [{ kind: "rule", ruleId: rule.id, revision: rule.revision }],
    renderedContent: `## 当前章节细纲（必须遵守）\n${detailedOutline}`
  };
}

function volumeItem(volume: Readonly<VolumeRecord>, content: string): ContextItem {
  return {
    kind: "volume_goal",
    segment: "stable_prefix",
    required: false,
    sourceRefs: [{ kind: "volume", volumeId: volume.id }],
    renderedContent: content
  };
}

function extensionItem(
  kind: "writing_constraints" | "hook_design",
  value: Readonly<Record<string, unknown>>,
  rule: Readonly<RuleRecord>
): ContextItem {
  return {
    kind: `extension:${kind}`,
    segment: "dynamic_suffix",
    required: false,
    sourceRefs: [{ kind: "rule", ruleId: rule.id, revision: rule.revision }],
    renderedContent: `${kind === "writing_constraints" ? "## 写作约束" : "## 钩子设计"}\n${renderJsonObject(value)}`
  };
}

function recentChaptersItem(chapters: readonly WriterRecentChapterSource[]): ContextItem {
  const inStoryOrder = chapters.toSorted(
    (left, right) => left.chapterNumber - right.chapterNumber || left.chapterId.localeCompare(right.chapterId)
  );
  const rendered = inStoryOrder.map((chapter) => {
    const title = normalizeText(chapter.title);
    const heading =
      title.length === 0
        ? `### 第 ${String(chapter.chapterNumber)} 章`
        : `### 第 ${String(chapter.chapterNumber)} 章：${title}`;
    return `${heading}\n${normalizeText(chapter.content)}`;
  });
  return {
    kind: "recent_chapters",
    segment: "semi_stable",
    required: false,
    sourceRefs: inStoryOrder.map((chapter) => ({
      kind: "chapter_git",
      chapterId: chapter.chapterId,
      gitRef: chapter.gitRef
    })),
    renderedContent: ["## 最近章节正文", ...rendered].join("\n\n")
  };
}

interface Selection {
  readonly includeVolume: boolean;
  readonly includeWritingConstraints: boolean;
  readonly includeHookDesign: boolean;
  readonly recentChapters: readonly WriterRecentChapterSource[];
}

interface AssemblyParts {
  readonly baseline: readonly ContextItem[];
  readonly extensions: readonly ContextItem[];
  readonly stablePrefixMessages: readonly LlmMessage[];
  readonly dynamicSuffixMessages: readonly LlmMessage[];
  readonly messages: readonly LlmMessage[];
}

function messageForItems(items: readonly ContextItem[]): LlmMessage | null {
  if (items.length === 0) return null;
  return { role: "user", content: items.map((item) => item.renderedContent).join("\n\n") };
}

function buildAssemblyParts(input: {
  readonly outline: ContextItem;
  readonly volume: ContextItem | null;
  readonly writingConstraints: ContextItem | null;
  readonly hookDesign: ContextItem | null;
  readonly selection: Readonly<Selection>;
}): AssemblyParts {
  const stableItems = input.selection.includeVolume && input.volume !== null ? [input.volume] : [];
  const semiStableItems =
    input.selection.recentChapters.length === 0 ? [] : [recentChaptersItem(input.selection.recentChapters)];
  const dynamicBaselineItems = [input.outline];
  const extensions = [
    ...(input.selection.includeWritingConstraints && input.writingConstraints !== null
      ? [input.writingConstraints]
      : []),
    ...(input.selection.includeHookDesign && input.hookDesign !== null ? [input.hookDesign] : [])
  ];

  const systemMessage: LlmMessage = { role: "system", content: WRITER_SYSTEM_PROMPT };
  const stableMessage = messageForItems(stableItems);
  const semiStableMessage = messageForItems(semiStableItems);
  const dynamicMessage = messageForItems([...dynamicBaselineItems, ...extensions]);
  if (dynamicMessage === null) {
    throw new ContextSourceContractError("Writer 装配缺少必需的章节细纲消息");
  }
  const stablePrefixMessages = [systemMessage, ...(stableMessage === null ? [] : [stableMessage])];
  const dynamicSuffixMessages = [...(semiStableMessage === null ? [] : [semiStableMessage]), dynamicMessage];
  return {
    baseline: [...stableItems, ...semiStableItems, ...dynamicBaselineItems],
    extensions,
    stablePrefixMessages,
    dynamicSuffixMessages,
    messages: [...stablePrefixMessages, ...dynamicSuffixMessages]
  };
}

function validateRecentSources(
  sources: readonly WriterRecentChapterSource[],
  chapter: Readonly<ChapterRecord>
): readonly WriterRecentChapterSource[] {
  const seenIds = new Set<string>();
  const seenNumbers = new Set<number>();
  const usableSources: WriterRecentChapterSource[] = [];
  for (const source of sources) {
    if (seenIds.has(source.chapterId) || seenNumbers.has(source.chapterNumber)) {
      throw new ContextSourceContractError("recentChapters 含重复章节");
    }
    seenIds.add(source.chapterId);
    seenNumbers.add(source.chapterNumber);
    if (
      source.projectId !== chapter.projectId ||
      source.volumeId !== chapter.volumeId ||
      source.chapterNumber < 1 ||
      source.chapterNumber >= chapter.chapterNumber ||
      source.gitRef.length === 0
    ) {
      throw new ContextSourceContractError(`recentChapters 来源与当前章节快照不一致：${source.chapterId}`);
    }
    // 已发布章节可以合法为空；recent originals 是可选上下文，空源不伪造提示也不阻断装配。
    if (normalizeText(source.content).length > 0) {
      usableSources.push(source);
    }
  }
  // 取材优先级：离当前章最近者优先；最终 prompt 由 recentChaptersItem 恢复正文顺序。
  return usableSources.toSorted(
    (left, right) => right.chapterNumber - left.chapterNumber || left.chapterId.localeCompare(right.chapterId)
  );
}

function validateWriterSources(input: {
  readonly sources: Readonly<WriterContextSources>;
  readonly projectId: ProjectId;
  readonly chapterId: ChapterId;
  readonly ruleId: RuleId;
  readonly ruleRevision: number;
  readonly toRuleConflictCurrent: (rule: Readonly<RuleRecord>) => unknown;
}): {
  readonly project: ProjectRecord;
  readonly chapter: ChapterRecord;
  readonly rule: RuleRecord;
  readonly volume: VolumeRecord;
  readonly detailedOutline: string;
  readonly recentChapters: readonly WriterRecentChapterSource[];
} {
  const { sources, projectId, chapterId, ruleId, ruleRevision } = input;
  const chapter = sources.chapter;
  const project = sources.project;
  if (chapter === null || project === null) {
    throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
  }
  if (
    chapter.deletedAt !== null ||
    chapter.id !== chapterId ||
    chapter.projectId !== projectId ||
    project.deletedAt !== null ||
    project.id !== projectId
  ) {
    throw new DomainError("chapter.not_found", { params: { chapter_id: chapterId } });
  }

  const volume = sources.volume;
  if (volume === null) {
    throw new DomainError("volume.not_found", {
      params: { project_id: projectId, volume_id: chapter.volumeId }
    });
  }
  if (volume.deletedAt !== null || volume.id !== chapter.volumeId || volume.projectId !== projectId) {
    throw new DomainError("volume.not_found", {
      params: { project_id: projectId, volume_id: chapter.volumeId }
    });
  }

  const rule = sources.rule;
  if (rule === null) {
    throw new DomainError("rule.not_found", { params: { rule_id: ruleId } });
  }
  if (
    rule.deletedAt !== null ||
    rule.id !== ruleId ||
    rule.projectId !== projectId ||
    rule.volumeId !== chapter.volumeId ||
    rule.chapterNumber !== chapter.chapterNumber
  ) {
    throw new DomainError("rule.not_found", { params: { rule_id: ruleId } });
  }
  if (rule.revision !== ruleRevision) {
    throw new ConflictDomainError("rule.revision_conflict", input.toRuleConflictCurrent(rule), {
      params: {
        rule_id: rule.id,
        expected_revision: ruleRevision,
        actual_revision: rule.revision
      }
    });
  }

  const detailedOutline = normalizeText(rule.detailedOutline);
  if (detailedOutline.length === 0) {
    throw new DomainError("project.minimum_structure_missing", {
      params: { project_id: projectId, chapter_id: chapterId }
    });
  }

  return {
    project,
    chapter,
    rule,
    volume,
    detailedOutline,
    recentChapters: validateRecentSources(sources.recentChapters, chapter)
  };
}

function hashMessages(messages: readonly LlmMessage[]): string {
  return sha256Hex(canonicalJson(messages));
}

export function createContextOrchestrator(deps: Readonly<ContextOrchestratorDeps>): ContextOrchestrator {
  return {
    async assemble(ctx, request, options) {
      options?.executionSignal?.throwIfAborted();
      if (request.agent !== "writer" || request.taskKind !== "writer_chapter_draft") {
        throw new UnsupportedContextAssemblyError(request.agent, request.taskKind);
      }
      requireInputBudget(request.inputBudgetTokens);
      const chapterId = requireString(request.chapterId, "chapter_id");
      const ruleId = requireString(request.ruleId, "rule_id");
      const ruleRevision = requireRuleRevision(request.ruleRevision);

      const sources = await deps.source.loadWriterContext(
        ctx,
        {
          projectId: request.projectId,
          chapterId,
          ruleId,
          ruleRevision
        },
        options
      );
      options?.executionSignal?.throwIfAborted();
      const validated = validateWriterSources({
        sources,
        projectId: request.projectId,
        chapterId,
        ruleId,
        ruleRevision,
        toRuleConflictCurrent: deps.toRuleConflictCurrent
      });

      const outline = outlineItem(validated.rule, validated.detailedOutline);
      const renderedVolumeGoal = volumeGoalContent(validated.volume);
      const volume = renderedVolumeGoal === null ? null : volumeItem(validated.volume, renderedVolumeGoal);
      const writingConstraints = nonemptyJsonObject(validated.rule.writingConstraints)
        ? extensionItem("writing_constraints", validated.rule.writingConstraints, validated.rule)
        : null;
      const hookDesign = nonemptyJsonObject(validated.rule.hookDesign)
        ? extensionItem("hook_design", validated.rule.hookDesign, validated.rule)
        : null;

      let selection: Selection = {
        includeVolume: false,
        includeWritingConstraints: false,
        includeHookDesign: false,
        recentChapters: []
      };
      const dropped: string[] = [];
      const partsFor = (candidate: Readonly<Selection>): AssemblyParts =>
        buildAssemblyParts({ outline, volume, writingConstraints, hookDesign, selection: candidate });
      const requiredParts = partsFor(selection);
      const requiredTokens = estimateLlmMessagesTokens(requiredParts.messages);
      if (requiredTokens > request.inputBudgetTokens) {
        throw new BudgetExceededError(request.inputBudgetTokens, requiredTokens);
      }

      const trySelection = (candidate: Readonly<Selection>, droppedKey: string): void => {
        if (estimateLlmMessagesTokens(partsFor(candidate).messages) <= request.inputBudgetTokens) {
          selection = candidate;
        } else {
          dropped.push(droppedKey);
        }
      };

      if (volume !== null) {
        trySelection({ ...selection, includeVolume: true }, "volume_goal");
      }
      if (writingConstraints !== null) {
        trySelection({ ...selection, includeWritingConstraints: true }, "extension:writing_constraints");
      }
      if (hookDesign !== null) {
        trySelection({ ...selection, includeHookDesign: true }, "extension:hook_design");
      }
      for (const recent of validated.recentChapters) {
        trySelection(
          { ...selection, recentChapters: [...selection.recentChapters, recent] },
          `recent_chapters:${String(recent.chapterNumber)}:${recent.chapterId}`
        );
      }

      const finalParts = partsFor(selection);
      const unavailable: ContextUnavailableItem[] = [
        ...(volume === null ? [{ kind: "volume_goal", reason: "missing_source" } as const] : []),
        { kind: "related_plotlines", reason: "not_persisted" },
        { kind: "character_states", reason: "not_persisted" },
        { kind: "world_rules", reason: "not_persisted" },
        ...(validated.recentChapters.length === 0
          ? [
              {
                kind: "recent_chapters",
                reason: validated.chapter.chapterNumber === 1 ? "not_applicable" : "missing_source"
              } as const
            ]
          : []),
        { kind: "current_arc_summary", reason: "not_persisted" },
        { kind: "foreshadowing_states", reason: "not_persisted" },
        ...(writingConstraints === null
          ? [{ kind: "extension:writing_constraints", reason: "missing_source" } as const]
          : []),
        ...(hookDesign === null ? [{ kind: "extension:hook_design", reason: "missing_source" } as const] : [])
      ];
      const itemsIncluded = [...finalParts.baseline, ...finalParts.extensions].map((item) => item.kind);
      const totalTokensUsed = estimateLlmMessagesTokens(finalParts.messages);
      const stablePrefixHash = hashMessages(finalParts.stablePrefixMessages);
      const dynamicSuffixHash = hashMessages(finalParts.dynamicSuffixMessages);
      const assemblyFingerprint = sha256Hex(
        canonicalJson({
          templateVersion: WRITER_TEMPLATE_VERSION,
          agent: request.agent,
          taskKind: request.taskKind,
          itemsIncluded,
          itemsDropped: dropped,
          itemsUnavailable: unavailable,
          messageRoles: finalParts.messages.map((message) => message.role)
        })
      );

      return {
        messages: finalParts.messages,
        baseline: { items: finalParts.baseline },
        extensions: { items: finalParts.extensions },
        metadata: {
          taskId: request.taskId ?? (deps.createTaskId ?? createUuidV7)(),
          inputBudgetTokens: request.inputBudgetTokens,
          sourceSnapshot: {
            chapterRevision: validated.chapter.revision,
            ruleRevision: validated.rule.revision,
            baseGitRef: validated.chapter.gitRef
          },
          totalTokensUsed,
          itemsIncluded,
          itemsDropped: dropped,
          itemsUnavailable: unavailable,
          degradationLevel: 0,
          assemblyFingerprint,
          stablePrefixHash,
          dynamicSuffixHash,
          cacheEligibleTokensEstimate: estimateLlmMessagesTokens(finalParts.stablePrefixMessages)
        }
      };
    }
  };
}
