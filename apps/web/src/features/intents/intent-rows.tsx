/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在章节侧栏按稳定标识编辑意图类型、简述、关联大纲及预计回收章。
 */

"use client";
import * as React from "react";
import { AuthorIntentKindSchema, type OutlineTreeResponse } from "@narrative-maestro/shared";
import { z } from "zod";
import { projectOutlineNodes } from "../outline/outline-tree.tsx";
import { allowsPayoff, intentLabels, newIntent, type IntentInput } from "./intent-fields.ts";
import styles from "./intent-sidebar.module.css";

interface IntentRowsProps {
  readonly rows: readonly IntentInput[];
  readonly outline: OutlineTreeResponse | undefined;
  readonly change: (rows: readonly IntentInput[]) => void;
  readonly editable: boolean;
}

export function IntentRows({ rows, outline, change, editable }: IntentRowsProps): React.ReactElement {
  const add = React.useRef<HTMLButtonElement>(null);
  const next = React.useRef<string | null>(null);
  const id = React.useId();
  const options = React.useMemo(() => projectOutlineNodes(outline?.nodes ?? []), [outline]);
  React.useLayoutEffect(() => {
    if (next.current === null) return;
    (document.getElementById(id + next.current) ?? add.current)?.focus();
    next.current = null;
  }, [id, rows]);
  return (
    <>
      {rows.length === 0 ? <p className={styles["muted"]}>还没有写下创作意图。</p> : null}
      {rows.length > 0 ? (
        <div
          className={styles["entries"]}
          role="group"
          aria-label="创作意图列表"
          data-multiple={rows.length > 1}
          tabIndex={rows.length > 1 ? 0 : undefined}
        >
          {rows.map((row, index) => {
            const update = (values: Partial<IntentInput>): void => {
              const entry = { ...row, ...values };
              // 取消关联要恢复缺省字段。保留值为 undefined 的自有键不是合法 JSON。
              if (entry.related_outline_id === undefined) delete entry.related_outline_id;
              change(rows.map((v) => (v === row ? entry : v)));
            };
            const linked = row.related_outline_id;
            const selected =
              linked === undefined
                ? undefined
                : options.find(({ node }) => node.id.toLowerCase() === linked.toLowerCase());
            const label = `第 ${index + 1} 条`;
            return (
              <fieldset className={styles["item"]} key={row.id} disabled={!editable}>
                <legend>{label}</legend>
                <label>
                  类型
                  <select
                    aria-label={label + "类型"}
                    value={row.kind}
                    onChange={(event) => {
                      const kind = AuthorIntentKindSchema.safeParse(event.currentTarget.value);
                      if (kind.success) update({ kind: kind.data });
                    }}
                  >
                    {AuthorIntentKindSchema.options.map((kind) => (
                      <option value={kind} key={kind}>
                        {intentLabels[kind]}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  简述
                  <textarea
                    id={id + row.id}
                    rows={3}
                    aria-label={label + "简述"}
                    placeholder="写下这处变化的用意"
                    required
                    value={row.summary}
                    onChange={(event) => {
                      update({ summary: event.currentTarget.value });
                    }}
                  />
                  <small>{z.util.codePointLength(row.summary.trim())} / 500</small>
                </label>
                <label>
                  关联大纲（可选）
                  <select
                    aria-label={label + "关联大纲"}
                    value={selected?.node.id ?? linked ?? ""}
                    disabled={!outline}
                    onChange={(event) => {
                      update({ related_outline_id: event.currentTarget.value || undefined });
                    }}
                  >
                    <option value="">不关联</option>
                    {linked && !selected ? (
                      <option value={linked} disabled>
                        原来的大纲段落待确认
                      </option>
                    ) : null}
                    {options.map(({ node, level }) => (
                      <option key={node.id} value={node.id}>
                        {"　".repeat(Math.min(6, level - 1))}
                        {node.title}
                      </option>
                    ))}
                  </select>
                  {linked && !selected ? <small>没找到原来关联的大纲段落，请重新选择。</small> : null}
                </label>
                {allowsPayoff(row.kind) || row.payoff !== "" ? (
                  <label>
                    预计回收章节（可选）
                    <input
                      type="text"
                      inputMode="numeric"
                      value={row.payoff}
                      aria-label={label + "预计回收章节"}
                      onChange={(event) => {
                        update({ payoff: event.currentTarget.value });
                      }}
                    />
                    {!allowsPayoff(row.kind) ? <small>这种意图不需要回收章节，请清空这一项。</small> : null}
                  </label>
                ) : null}
                <div className={styles["bar"]}>
                  <details>
                    <summary>查看编号</summary>
                    <small>意图编号 {row.id}</small>
                    {linked ? (
                      <small>
                        {selected?.node.title ?? "原关联"} · {linked}
                      </small>
                    ) : null}
                  </details>
                  <button
                    type="button"
                    aria-label={"移除" + label}
                    onClick={() => {
                      next.current = rows[index + 1]?.id ?? rows[index - 1]?.id ?? "";
                      change(rows.filter((v) => v !== row));
                    }}
                  >
                    移除
                  </button>
                </div>
              </fieldset>
            );
          })}
        </div>
      ) : null}
      <div className={styles["bar"]}>
        <button
          ref={add}
          type="button"
          disabled={!editable || rows.length >= 20}
          onClick={() => {
            if (!editable || rows.length >= 20) return;
            const entry = newIntent();
            next.current = entry.id;
            change([...rows, entry]);
          }}
        >
          添加意图
        </button>
        <small>{rows.length} / 20 条</small>
      </div>
    </>
  );
}
