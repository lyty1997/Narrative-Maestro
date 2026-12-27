/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为新建和编辑共用叙述要求与结尾输入，只修改作者实际填写的内容。
 */

"use client";

import * as React from "react";
import type { RuleResource } from "@narrative-maestro/shared";
import { sourceField } from "../workspace/textarea.ts";
import type { RulePatchForm } from "./patch-draft.ts";
import { planText } from "./plan-text.ts";

export function PlanFields({
  form,
  base,
  update
}: Readonly<{
  form: RulePatchForm;
  base?: RuleResource;
  update: (patch: Partial<RulePatchForm>) => void;
}>): React.ReactElement {
  const id = React.useId();
  const { note, ending, details } = planText(form, base);
  return (
    <>
      {note ? (
        <>
          <label htmlFor={id + "-note"}>想怎么讲？</label>
          <textarea
            id={id + "-note"}
            placeholder="例如，只写林晚看得见的事。"
            {...sourceField(
              note.value,
              (text) => {
                update({ writing_constraints: note.replace(text) });
              },
              note.origin
            )}
          />
        </>
      ) : null}
      {ending ? (
        <>
          <label htmlFor={id + "-ending"}>结尾想留下什么？</label>
          <textarea
            id={id + "-ending"}
            placeholder="例如，信封里只有一张车票，先不揭晓寄信人。"
            {...sourceField(
              ending.value,
              (text) => {
                update({ hook_design: ending.replace(text) });
              },
              ending.origin
            )}
          />
        </>
      ) : null}
      {details.length ? <pre>{details.join("\n")}</pre> : null}
    </>
  );
}
