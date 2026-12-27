/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在明确选择建议和目标后显示实际合并结果，确认时复查选区和稿件代次。
 */

"use client";
import * as React from "react";
import type { TextRange } from "@narrative-maestro/shared";
import { Byline } from "../cli/byline.tsx";
import { LocalComparison } from "../versions/local-comparison.tsx";
import { EditorDialog } from "./editor-dialog.tsx";
import type { ActiveDraftState } from "./sync-state.ts";
import { applies, compareCandidate, type Candidate, type Comparison } from "./proposal-model.ts";
import { moveInProposal, readRange, visibleText, whole } from "./proposal-selection.ts";
import styles from "./draft-proposals.module.css";

interface Props {
  readonly state: ActiveDraftState;
  readonly candidate: Candidate;
  readonly enabled: boolean;
  readonly current: () => boolean;
  readonly accept: (preview: Comparison) => void;
  readonly dismiss: () => void;
}
function same(left: TextRange, right: TextRange) {
  return left.start === right.start && left.end === right.end;
}

export function ProposalPreview({
  state,
  candidate,
  enabled,
  current,
  accept,
  dismiss
}: Props): React.ReactNode {
  const [preview, setPreview] = React.useState<Comparison | null>(null);
  const [notice, setNotice] = React.useState("");
  const [partial, setPartial] = React.useState(false);
  const [place, setPlace] = React.useState(false);
  const source = React.useRef<HTMLTextAreaElement>(null);
  const target = React.useRef<HTMLTextAreaElement>(null);
  // 浏览器会给从未触碰的文本框一个默认光标。仅在本次选择框里明确定位后才可插入。
  const positioned = React.useRef<HTMLTextAreaElement | null>(null);
  function position(event: React.SyntheticEvent<HTMLTextAreaElement>) {
    positioned.current = event.currentTarget;
    setNotice("");
  }
  const text = state.edit?.content ?? "";
  const valid = applies(state, candidate);
  const append = candidate.mode === "continue";
  const byline = "cli_contribution_id" in candidate.ref ? <Byline executor={candidate.executor} /> : null;
  const movable = !append && !candidate.target && text.length > 0;
  function ranges() {
    const from = partial ? readRange(candidate.text, source.current) : whole(candidate.text);
    const full = whole(text);
    const to = append
      ? { start: full.end, end: full.end }
      : (candidate.target ?? (movable && place ? readRange(text, target.current) : full));
    return from && from.start !== from.end && to ? { from, to } : null;
  }
  function compare() {
    if (!current()) return;
    if (movable && place && positioned.current !== target.current) {
      setNotice("请在原稿中点选插入处或选中要替换的文字。");
      return;
    }
    const chosen = ranges();
    const result = chosen && compareCandidate(state, candidate, chosen.from, chosen.to);
    setNotice(
      !chosen ? "请重新选中想采用的文字。" : !result ? "无法按当前选择合并。请检查所选文字与篇幅。" : ""
    );
    setPreview(result);
  }
  function confirm(checked: Comparison) {
    const chosen = ranges();
    setPreview(null);
    if (
      !current() ||
      checked.state !== state ||
      checked.candidate !== candidate ||
      !chosen ||
      !same(chosen.from, checked.source) ||
      !same(chosen.to, checked.target)
    ) {
      setNotice("文字或选择有变化，请重新对比。");
      return;
    }
    accept(checked);
  }
  return (
    <section className={styles["draft"]} aria-label="建议稿">
      <h4>{append ? "续写建议" : candidate.mode === "rewrite" ? "改写建议" : "另拟的一稿"}</h4>
      {byline}
      <textarea
        readOnly
        aria-label="建议正文"
        ref={source}
        onKeyDown={moveInProposal}
        rows={5}
        value={visibleText(candidate.text)}
      />
      {valid ? (
        <>
          <label className={styles["option"]}>
            <input
              type="checkbox"
              checked={partial}
              onChange={(event) => {
                setPartial(event.target.checked);
              }}
            />
            只用建议中选中的文字
          </label>
          {movable ? (
            <>
              <label className={styles["option"]}>
                <input
                  type="checkbox"
                  checked={place}
                  onChange={(event) => {
                    positioned.current = null;
                    setNotice("");
                    setPlace(event.target.checked);
                  }}
                />
                指定放入原稿的位置
              </label>
              {place ? (
                <label>
                  在原稿中点选插入处，或选中要替换的文字
                  <textarea
                    key={state.edit?.generation}
                    aria-label="选择放入位置"
                    ref={target}
                    onClick={position}
                    onSelect={(event) => {
                      const field = event.currentTarget;
                      if (field.selectionStart !== field.selectionEnd) position(event);
                    }}
                    onKeyDown={(event) => {
                      if (moveInProposal(event)) position(event);
                    }}
                    readOnly
                    rows={5}
                    value={visibleText(text)}
                  />
                </label>
              ) : null}
            </>
          ) : null}
          <p>
            {append
              ? "只会接在本章末尾。"
              : candidate.target
                ? "只替换委托时选中的原文。"
                : movable && !place
                  ? "将替换整章，确认前可以检查全文。"
                  : text === ""
                    ? "确认后写入空白稿。"
                    : null}
          </p>
        </>
      ) : (
        <p role="status">
          {"cli_contribution_id" in candidate.ref
            ? "原稿或参考材料已有变化。可以对照，当前正文会保留。"
            : "这份建议针对之前的稿子。可以对照，当前正文会保留。"}
        </p>
      )}
      <div className={styles["actions"]}>
        {valid ? (
          <button type="button" disabled={!enabled} onClick={compare}>
            对比原稿
          </button>
        ) : (
          <details>
            <summary>对照当前稿</summary>
            <LocalComparison
              plain
              base={{ label: "当前稿", markdown: text }}
              head={{ label: "建议稿", markdown: candidate.text }}
            />
          </details>
        )}
        <button type="button" onClick={dismiss}>
          暂时不用
        </button>
      </div>
      {notice ? <p role="alert">{notice}</p> : null}
      {enabled && valid && preview?.state === state && preview.candidate === candidate ? (
        <EditorDialog
          title="确认要采用的改动"
          cancelLabel="返回修改选择"
          cancel={() => {
            setPreview(null);
          }}
          active={current}
          action={
            <button
              type="button"
              onClick={() => {
                confirm(preview);
              }}
            >
              采用到工作稿
            </button>
          }
        >
          {byline}
          <p>请核对下面的改动。采纳前会保留原稿，定稿和本章安排不变。</p>
          <LocalComparison
            plain
            base={{ label: "原稿", markdown: text }}
            head={{ label: "采用后", markdown: preview.content }}
          />
        </EditorDialog>
      ) : null}
    </section>
  );
}
