/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只列本书可选择的已保存版本，区分章节的工作稿和正式版。
 */

import type {
  CatalogVolume,
  ChapterSummary,
  CliGrant,
  CliKind,
  CliMaterial,
  OutlineTreeNodeResource,
  RuleResource
} from "@narrative-maestro/shared";
import { cliPlanOriginal } from "@narrative-maestro/shared";
import {
  CHAPTER_LIST_PAGE_SIZE,
  RULE_LIST_PAGE_SIZE,
  createQueryOperationContextOwner
} from "../../api/query-options.ts";
import { fetchChapterListPage, fetchVolumeList, volumeName } from "../chapters/api.ts";
import { fetchOutlineTree } from "../outline/api.ts";
import { fetchRuleListPage } from "../rules/api.ts";
export const verbs: Record<CliKind, string> = {
  discussion: "讨论建议",
  draft: "整章候选稿",
  review_note: "审阅意见"
};
export const names: Record<CliMaterial["kind"], string> = {
  draft: "工作稿",
  chapter: "正式版",
  outline: "大纲",
  rule: "本章安排"
};
export interface MaterialChoice {
  ref: CliMaterial;
  label: string;
  plan?: ReturnType<typeof cliPlanOriginal>;
}
export interface SelectionMenu {
  choices: MaterialChoice[];
  targets: { id: string; label: string }[];
}
export function materialKey(m: CliMaterial): string {
  return m.kind + ":" + m.id;
}
function excerpt(text: string): string {
  const chars = Array.from(text.trim().replace(/\s+/gu, " "));
  return chars.slice(0, 35).join("") + (chars.length > 35 ? "…" : "");
}
export function versionLabel(item: CliMaterial, label: string): string {
  return label + " · 第" + String(item.revision) + "版";
}
export function savedChoice(
  item: CliMaterial,
  choices: readonly MaterialChoice[]
): MaterialChoice | undefined {
  return choices.find((c) => materialKey(c.ref) === materialKey(item) && c.ref.revision === item.revision);
}
export function materialLabel(
  item: CliMaterial,
  choices: readonly MaterialChoice[],
  targets: SelectionMenu["targets"] = []
): string {
  const known = savedChoice(item, choices);
  if (known) return versionLabel(item, known.label);
  const chapter =
    item.kind === "chapter" || item.kind === "draft" ? targets.find((t) => t.id === item.id) : null;
  // 只用当前章节名定位原章，不把新稿标题、梗概或正文冒充旧版内容。
  const location = chapter ? "当前章名「" + chapter.label + "」 · " : "";
  return versionLabel(item, location + names[item.kind]);
}
export function scopeText(grant: Pick<CliGrant, "allow">): string {
  return grant.allow.map((k) => verbs[k]).join("、") || "仅供阅读";
}
export function buildMenu(
  nodes: readonly OutlineTreeNodeResource[],
  rules: readonly RuleResource[],
  chapters: readonly ChapterSummary[],
  volumes: readonly CatalogVolume[] = []
): SelectionMenu {
  const choices: MaterialChoice[] = [];
  const targets: SelectionMenu["targets"] = [];
  const stack = [...nodes].reverse();
  while (stack.length) {
    const node = stack.pop();
    if (!node) break;
    choices.push({
      ref: { kind: "outline", id: node.id, revision: node.revision },
      label:
        "大纲 · " +
        node.title +
        "（第" +
        String(choices.length + 1) +
        "项）" +
        (node.body.trim() ? " " + excerpt(node.body) : "")
    });
    for (let i = node.children.length - 1; i >= 0; i--) {
      const child = node.children[i];
      if (child) stack.push(child);
    }
  }
  const sections = new Map(volumes.map((volume) => [volume.volume_id, volume]));
  if (
    sections.size !== volumes.length ||
    new Set(volumes.map((v) => v.volume_number)).size !== volumes.length
  )
    throw new Error("目录卷信息重复，请重新核对");
  for (const rule of rules) {
    const volume = sections.get(rule.volume_id);
    if (!volume) throw new Error("无法核对安排所属的卷，请重新读取");
    const ref = { kind: "rule" as const, id: rule.id, revision: rule.revision };
    const location = volumeName(volume) + " · 第" + String(rule.chapter_number) + "章安排";
    choices.push({
      ref,
      label: location + " · " + (excerpt(rule.detailed_outline) || "未写梗概"),
      plan: cliPlanOriginal(ref, rule.detailed_outline, rule.writing_constraints, rule.hook_design)
    });
  }
  for (const chapter of chapters) {
    const label = "第" + String(chapter.chapter_number) + "章 " + chapter.title;
    targets.push({ id: chapter.id, label });
    if (chapter.has_unpublished_draft)
      choices.push({
        ref: { kind: "draft", id: chapter.id, revision: chapter.draft_revision },
        label: label + " · 工作稿"
      });
    if (chapter.git_ref !== null)
      choices.push({
        ref: { kind: "chapter", id: chapter.id, revision: chapter.revision },
        label: label + " · 正式版"
      });
  }
  return { choices, targets };
}
// 不在页面间缓存共享材料。翻页时若出现重复身份，拒绝拼接不一致的目录。
export async function pages<T extends { id: string }>(
  read: (input: { cursor?: string }) => Promise<{ items: readonly T[]; next_cursor: string | null }>
): Promise<T[]> {
  const all = new Map<string, T>();
  const visited = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await read(cursor ? { cursor } : {});
    for (const item of page.items) {
      if (all.has(item.id)) throw new Error("材料列表已变化");
      all.set(item.id, item);
    }
    cursor = page.next_cursor;
    if (cursor !== null) {
      if (visited.has(cursor)) throw new Error("重复页");
      visited.add(cursor);
    }
  } while (cursor !== null);
  return [...all.values()];
}
export async function loadMenu(projectId: string, signal: AbortSignal): Promise<SelectionMenu> {
  const context = createQueryOperationContextOwner()(signal);
  const base = { project_id: projectId };
  const [tree, rules, chapters] = await Promise.all([
    fetchOutlineTree(base, context),
    pages<RuleResource>((page) =>
      fetchRuleListPage({ ...base, ...page, limit: RULE_LIST_PAGE_SIZE }, context)
    ),
    pages<ChapterSummary>((page) =>
      fetchChapterListPage({ ...base, ...page, limit: CHAPTER_LIST_PAGE_SIZE }, context)
    )
  ]);
  const volumes = rules.length ? await fetchVolumeList(projectId, context) : [];
  return buildMenu(tree.nodes, rules, chapters, volumes);
}
