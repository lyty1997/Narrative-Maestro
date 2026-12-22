/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在作者看到的章节安排和原有完整字段之间无损往返，保留历史设置和意图。
 */

import { stringifyJsonData, type RuleResource } from "@narrative-maestro/shared";
import { parseFormJsonObject } from "../../api/operation-utils.ts";
import { sourceEdit } from "../workspace/textarea.ts";
import { isAuthorIntentList, type RulePatchForm } from "./patch-draft.ts";

export function perspective(value: string | undefined): string | undefined {
  switch (value) {
    case undefined:
      return undefined;
    case "first":
    case "first_person":
      return "第一人称";
    case "second":
    case "second_person":
      return "第二人称";
    case "third":
    case "third_person":
      return "第三人称";
    case "third_person_limited":
      return "第三人称限知视角";
    case "omniscient":
      return "全知视角";
    case "third_person_omniscient":
      return "第三人称全知视角";
    default:
      return value;
  }
}

type Group = Record<string, unknown>;

function readGroup(source: string): Group | null {
  try {
    return parseFormJsonObject(source, "章节安排", Error);
  } catch {
    // 不能把读不回的旧设置当成空对象，否则编辑一处就会清掉整组。
    return null;
  }
}

type PlanField = Readonly<{ value: string; replace: (next: string) => string }> | null;

function textField(group: Group | null, key: string, original?: Group, alternative?: string): PlanField {
  if (!group) return null;
  // 清空会从草稿中删除键。再次输入时仍由本次编辑的原件决定旧字段名，不能把历史字段迁到新键。
  if (
    alternative &&
    (Object.hasOwn(group, alternative) || (original && Object.hasOwn(original, alternative)))
  ) {
    if (Object.hasOwn(group, key) || (original && Object.hasOwn(original, key))) return null;
    key = alternative;
  }
  const value = group[key];
  const origin = original?.[key];
  if (
    (value !== undefined && typeof value !== "string") ||
    (origin !== undefined && typeof origin !== "string")
  )
    return null;
  return {
    value: value ?? "",
    replace: (next: string): string => {
      return stringifyJsonData(
        next === ""
          ? Object.fromEntries(Object.entries(group).filter(([field]) => field !== key))
          : { ...group, [key]: sourceEdit(value ?? "", next, origin) }
      );
    }
  };
}

export function planText(
  form: RulePatchForm,
  base?: RuleResource
): Readonly<{
  note: PlanField;
  ending: PlanField;
  details: readonly string[];
}> {
  const writing = readGroup(form.writing_constraints);
  const hook = readGroup(form.hook_design);
  const note = textField(writing, "author_note", base?.writing_constraints);
  const ending = textField(hook, "ending", base?.hook_design, "ending_hook");
  const details: string[] = [];
  function show(label: string, value: unknown, view = false): void {
    if (typeof value !== "string") return;
    const display = view ? perspective(value) : value;
    details.push(label + "：" + (display === "" ? "（空）" : (display ?? value)));
  }
  if (!note) details.push("已保留原来的写作要求，这一项暂时无法直接修改。");
  show("叙述视角", writing?.["perspective"], true);
  show("叙事视点", writing?.["pov"], true);
  show("语气", writing?.["tone"]);
  if (!ending) {
    show("结尾", hook?.["ending"]);
    show("结尾悬念", hook?.["ending_hook"]);
    details.push("已保留原来的结尾设置，这一项暂时无法直接修改。");
  }
  const intents = hook?.["author_intents"];
  if (intents !== undefined) {
    if (isAuthorIntentList(intents)) {
      for (const intent of intents) show("创作意图", intent.summary);
    } else details.push("暂时无法显示创作意图，原有内容已保留。");
  }
  return { note, ending, details };
}

export function planSummary(form: RulePatchForm): string {
  const { note, ending, details } = planText(form);
  return [
    "本章细纲：\n" + form.detailed_outline,
    ...(note?.value ? ["写作要求：\n" + note.value] : []),
    ...(ending?.value ? ["结尾安排：\n" + ending.value] : []),
    ...details
  ].join("\n");
}
