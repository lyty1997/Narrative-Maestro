/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以所选的两份授权快照逐行对比，保留原文并显式标注计算限制。
 */

"use client";

import * as React from "react";
import { compareLines, type ComparisonLine } from "./line-comparison.ts";
import { CopyText } from "./copy-text.tsx";
import styles from "./versions.module.css";

export interface ComparisonSource {
  readonly label: string;
  readonly markdown: string;
}
export interface ComparisonProps {
  readonly base: ComparisonSource;
  readonly head: ComparisonSource;
  readonly plain?: boolean;
}
const names = {
  same: "相同",
  added: "＋ 新增",
  removed: "− 删除",
  before: "− 修改前",
  after: "＋ 修改后"
} satisfies Record<ComparisonLine["kind"], string>;
const reasons = { size: "文本过长", lines: "单份文本超过 2,000 行", work: "差异量或计算时间达到上限" };

function Source({ source }: { readonly source: ComparisonSource }): React.ReactElement {
  return (
    <details className={styles["source"]}>
      <summary>
        {source.label} · 原文{source.markdown === "" ? "（空文本）" : ""}
      </summary>
      <CopyText text={source.markdown} label={`复制${source.label}原文`} />
      <pre tabIndex={0} className={styles["text"]}>
        {source.markdown}
      </pre>
    </details>
  );
}

// 先转义原文里可能与记号相同的字符，保证两份不同的行不会因展示替换而看起来相同。
function visibleSpaces(text: string): string {
  return text
    .replaceAll("\\", "\\\\")
    .replaceAll("·", "\\·")
    .replaceAll("⇥", "\\⇥")
    .replaceAll("␍", "\\␍")
    .replaceAll("\r", "␍")
    .replaceAll("\t", "⇥")
    .replaceAll(" ", "·");
}

function Line({
  line,
  marks
}: {
  readonly line: ComparisonLine;
  readonly marks: boolean;
}): React.ReactElement {
  return (
    <li data-change={line.kind}>
      <span>{names[line.kind]}</span>
      <span aria-label="起点行号与终点行号">
        {line.left ?? "—"} → {line.right ?? "—"}
      </span>
      <code>{line.content === "" ? <i>空行</i> : marks ? visibleSpaces(line.content) : line.content}</code>
      {marks ? <small>{line.ending}</small> : null}
    </li>
  );
}

export function LocalComparison({
  base,
  head,
  plain = false
}: Readonly<ComparisonProps>): React.ReactElement {
  // 仅在传入的原文上计算。任何一次换稿都使旧方向失效，即便两次选择名称相同。
  const identity = React.useMemo(
    () => Symbol("本次对比"),
    [base.markdown, head.markdown, base.label, head.label]
  );
  const [marks, setMarks] = React.useState(!plain);
  const [reverse, setReverse] = React.useState<symbol | null>(null);
  const reversed = reverse === identity;
  const [left, right] = reversed ? [head, base] : [base, head];
  const comparison = React.useMemo(
    () => compareLines(left.markdown, right.markdown),
    [left.markdown, right.markdown]
  );
  return (
    <section className={styles["comparison"]} aria-label="本地逐行对比">
      <div className={styles["header"]}>
        <h3>逐行对比</h3>
        <button
          type="button"
          onClick={() => {
            setReverse(reversed ? null : identity);
          }}
        >
          反向对比
        </button>
      </div>
      <p className={styles["direction"]}>
        {left.label} → {right.label}
      </p>
      {comparison.kind === "equal" ? (
        <p role="status">两份原文完全相同。</p>
      ) : comparison.kind === "limited" ? (
        <p role="alert" className={styles["warning"]}>
          对比不完整。{reasons[comparison.reason]}，请查看下方两份原文。
        </p>
      ) : (
        <>
          {plain ? (
            <label>
              <input
                type="checkbox"
                checked={marks}
                onChange={(e) => {
                  setMarks(e.target.checked);
                }}
              />{" "}
              显示空格和换行符
            </label>
          ) : null}
          {marks ? (
            <p className={styles["meta"]}>
              仅在本机计算。行号从起点指向终点，· 表示空格，⇥ 表示制表符，␍
              表示回车。原文中的这些符号和反斜线前加反斜线。
            </p>
          ) : null}
          <ol aria-label="逐行变化" className={styles["lines"]} tabIndex={0}>
            {comparison.lines.map((line) => (
              <Line key={`${line.left}-${line.right}`} line={line} marks={marks} />
            ))}
          </ol>
        </>
      )}
      <Source source={left} />
      <Source source={right} />
    </section>
  );
}
