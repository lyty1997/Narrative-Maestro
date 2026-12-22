/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：复用冲突对话框，分开比较、选择正文、确认采用与明确放弃本机稿。
 */

"use client";

import * as React from "react";
import { ConflictDialog, type ConflictSnapshot } from "../../ui/conflict-dialog.tsx";
import type { AppStateAction } from "../../ui/app-state-model.ts";
import { CopyText } from "../versions/copy-text.tsx";
import type { ComparisonProps } from "../versions/local-comparison.tsx";
import { conflictView, versionCaption, type ConflictCopy, type ConflictView } from "./draft-conflict.ts";
import type { DraftSync } from "./draft-sync.ts";
import type { DraftConflict } from "./sync-state.ts";
import styles from "./conflict.module.css";

export interface DraftConflictPanelProps {
  readonly sync: DraftSync;
  readonly readOnly?: boolean;
  readonly notice?: string | undefined;
  readonly compare: React.ComponentType<ComparisonProps>;
  /** 仅移交给丢弃确认流程，本组件不能调用云端丢弃。 */
  readonly onRequestDiscard?: (conflict: DraftConflict) => void;
}

interface Pair {
  readonly left: ConflictCopy | undefined;
  readonly right: ConflictCopy;
}
interface Selection {
  readonly conflict: DraftConflict;
  readonly phase: "compare" | "adopt" | "accept" | "later" | "retired";
  readonly pair: Pair;
  readonly selected: ConflictCopy | null;
  readonly diff: boolean;
}

function combinations(copies: readonly ConflictCopy[]): Pair[] {
  if (copies.length === 1 && copies[0]) return [{ left: undefined, right: copies[0] }];
  return copies.flatMap((left, n) => copies.slice(n + 1).map((right) => ({ left, right })));
}
function snapshot(copy: ConflictCopy | undefined): ConflictSnapshot {
  return copy
    ? { kind: "text", label: copy.label, content: copy.content }
    : { kind: "unavailable", label: "另一份正文", description: "当前没有其他可比较的正文。" };
}
function VersionCaption({ label, compareTo }: Readonly<{ label: string; compareTo?: string | null }>) {
  const { description, number } = versionCaption(label, compareTo);
  return (
    <>
      {description}
      {number ? (
        <details key={number}>
          <summary>查看版本编号</summary>
          <code>{number}</code>
        </details>
      ) : null}
    </>
  );
}
function Source({ copy, git }: Readonly<{ copy: ConflictCopy; git: string | null }>): React.ReactElement {
  return (
    <div className={styles["source"]}>
      <CopyText label={`复制${copy.label}`} text={copy.content} />
      <div>
        <VersionCaption label={copy.origin} compareTo={git} />
      </div>
      {copy.updatedAt ? (
        <time dateTime={copy.updatedAt}>
          保存于 {new Date(copy.updatedAt).toLocaleString("zh-CN", { hour12: false })}
        </time>
      ) : null}
    </div>
  );
}
function named(
  id: string,
  label: string,
  intent: AppStateAction["intent"],
  onSelect: () => void
): AppStateAction {
  return { kind: "action", id, label, intent, onSelect };
}

function Comparison({
  sync,
  notice,
  compare: Compare,
  onRequestDiscard,
  conflict,
  view,
  error
}: Readonly<
  DraftConflictPanelProps & {
    conflict: DraftConflict;
    view: ConflictView;
    error: boolean;
  }
>): React.ReactNode {
  const pairs = React.useMemo(() => combinations(view.copies), [view]);
  const initial = (): Selection => {
    const pair = pairs[0];
    if (!pair) throw new Error("没有可展示的冲突正文。");
    return {
      phase: "compare",
      pair,
      selected: null,
      diff: false,
      conflict
    };
  };
  const [choice, setChoice] = React.useState<Selection>(initial);
  const latest = React.useRef<Selection | null>(null);
  const trigger = React.useRef<HTMLButtonElement>(null);
  React.useLayoutEffect(() => {
    latest.current = choice;
    if (choice.phase === "later") trigger.current?.focus();
    return () => {
      latest.current = null;
    };
  }, [choice]);
  // 相同来源名在再次竞争时可能代表不同的正文。整个选择必须随着证据失效。
  if (choice.conflict !== conflict) {
    setChoice(initial());
    return null;
  }
  if (choice.phase === "retired") return null;
  const active = (): boolean => latest.current === choice && sync.conflictState()?.conflict === conflict;
  const set = (next: Partial<Selection>): void => {
    if (!active()) return;
    latest.current = null;
    setChoice({ ...choice, ...next });
  };
  const dismiss = (): void => {
    set({ ...initial(), phase: "later" });
  };
  if (choice.phase === "later")
    return (
      <button
        ref={trigger}
        className={styles["open"]}
        type="button"
        onClick={() => {
          set(initial());
        }}
      >
        查看草稿冲突
      </button>
    );

  const comparing = choice.phase === "compare";
  const accepting = choice.phase === "accept";
  const { left, right } = choice.pair;
  const actions: AppStateAction[] = [];
  const writable = view.readOnly === null;
  const { selected } = choice;
  if (comparing) {
    if (writable && selected)
      actions.push(
        named("adopt", "基于当前版本继续编辑", "primary", () => {
          set({ phase: "adopt" });
        })
      );
    if (writable && view.canAccept)
      actions.push(
        named("server", "使用已保存的版本", "secondary", () => {
          const working = view.copies.find((c) => c.source === "l1");
          const server =
            view.copies.find((c) => c.source === "l2") ?? view.copies.find((c) => c.source === "l3");
          if (working && server)
            set({ phase: "accept", pair: { left: server, right: working }, selected: null, diff: false });
        })
      );
    actions.push(named("later", "稍后处理", "secondary", dismiss));
  } else {
    actions.push(
      named("back", "返回比较", "secondary", () => {
        set(initial());
      })
    );
    if (writable && accepting && view.canAccept)
      actions.push(
        named("confirm-server", "确认放弃本机工作稿", "danger", () => {
          if (!active()) return;
          latest.current = null;
          void sync.acceptServer(conflict);
        })
      );
    if (writable && choice.phase === "adopt" && selected)
      actions.push(
        named("confirm-adopt", "确认采用这份正文", "primary", () => {
          if (!active()) return;
          latest.current = null;
          void sync.adopt(conflict, selected.source);
        })
      );
  }

  function preventRetired(event: React.SyntheticEvent): void {
    if (!active()) {
      event.preventDefault();
      event.stopPropagation();
      if (latest.current === choice) setChoice({ ...choice, phase: "retired" });
    }
  }
  const title = comparing
    ? "比较冲突正文"
    : accepting
      ? "放弃这份本机工作稿？"
      : `采用${selected?.label ?? ""}？`;
  const description = comparing
    ? (notice ?? view.note) + "保存已暂停。你可以对比或复制原文。"
    : accepting
      ? "只删除这份本机工作稿。作品中的草稿和最近一次正式版的备份都会保留。"
      : "将用所选正文替换已保存的草稿和本机工作稿。正式版不变。";
  return (
    <div
      onClickCapture={preventRetired}
      onCopyCapture={preventRetired}
      onCutCapture={preventRetired}
      onDragStartCapture={preventRetired}
    >
      <ConflictDialog
        key={choice.phase}
        onDismiss={dismiss}
        model={{
          kind: "conflict",
          title,
          description,
          localSnapshot: snapshot(left),
          serverSnapshot: snapshot(right),
          actions
        }}
      >
        <div className={styles["content"]}>
          {error ? (
            <p role="alert" className={styles["warning"]}>
              上次操作未完成，请重新核实版本和本机备份。
            </p>
          ) : null}
          <div className={styles["current"]}>
            <strong>当前版本</strong> · <VersionCaption label={view.current} />
          </div>
          {comparing && pairs.length > 1 ? (
            <label>
              比较方向
              <select
                value={pairs.indexOf(choice.pair)}
                onChange={(event) => {
                  const pair = pairs.find((_, index) => String(index) === event.currentTarget.value);
                  if (pair) set({ pair, selected: null, diff: false });
                }}
              >
                {pairs.map(({ left: a, right: b }, index) => (
                  <option key={index} value={index}>
                    {a?.label} → {b.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <div className={styles["sources"]}>
            {left ? <Source copy={left} git={conflict.current.baseline.base_git_ref} /> : null}
            <Source copy={right} git={conflict.current.baseline.base_git_ref} />
          </div>
          {left ? (
            <>
              <button
                type="button"
                aria-expanded={choice.diff}
                onClick={() => {
                  set({ diff: !choice.diff });
                }}
              >
                {choice.diff ? "收起逐行对比" : "查看逐行对比"}
              </button>
              {choice.diff ? (
                <Compare
                  base={{ label: left.label, markdown: left.content }}
                  head={{ label: right.label, markdown: right.content }}
                />
              ) : null}
            </>
          ) : null}
          {view.readOnly !== null ? (
            <p className={styles["warning"]} role="alert">
              {view.readOnly} 当前仅可查看和复制。
            </p>
          ) : null}
          {comparing && writable ? (
            <label>
              选择要保留的正文
              <select
                value={selected?.source ?? ""}
                onChange={(event) => {
                  const item = view.copies.find((c) => c.source === event.currentTarget.value) ?? null;
                  const pair =
                    item && item !== left && item !== right
                      ? pairs.find((p) => p.left === item || p.right === item)
                      : null;
                  set({ selected: item, pair: pair ?? choice.pair, diff: false });
                }}
              >
                <option value="">请先选择正文</option>
                {view.copies.map((c) => (
                  <option key={c.source} value={c.source}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          {selected && !comparing ? (
            <p className={styles["warning"]}>
              已选中<strong>{selected.label}</strong>。确认后，只把这份正文保存为当前章节的新草稿。
            </p>
          ) : null}
          {accepting && view.cloudConflict ? (
            <p className={styles["warning"]}>
              放弃本机稿后，还需确认是否在最新正式版上继续写，才能继续保存。
            </p>
          ) : null}
          {comparing && writable && conflict.current.draft.has_unpublished_draft && onRequestDiscard ? (
            <button
              type="button"
              onClick={() => {
                if (!active()) return;
                dismiss();
                onRequestDiscard(conflict);
              }}
            >
              丢弃已保存的草稿…
            </button>
          ) : null}
        </div>
      </ConflictDialog>
    </div>
  );
}

export function DraftConflictPanel(props: Readonly<DraftConflictPanelProps>): React.ReactNode {
  const { sync } = props;
  const state = React.useSyncExternalStore(sync.observeConflict, sync.conflictState, () => null);
  const conflict = state?.conflict;
  const issue = state?.localFailure;
  const view = React.useMemo(() => {
    if (!conflict || issue === "foreign" || issue === "denied" || issue === "lock") return null;
    const result = conflictView(conflict);
    if (result && props.readOnly)
      return { ...result, canAccept: false, readOnly: "章节已更新。请先复制草稿，再重新打开本章。" };
    if (result && (issue === "changed" || issue === "invalid" || issue === "corrupt"))
      return {
        ...result,
        canAccept: false,
        readOnly: "暂时无法确认这份本机工作稿是否最新，请重新打开本章。"
      };
    return result;
  }, [conflict, issue, props.readOnly]);
  if (!state) return null;
  if (
    !conflict ||
    !view ||
    typeof props.compare !== "function" ||
    (props.onRequestDiscard !== undefined && typeof props.onRequestDiscard !== "function")
  )
    return <p role="alert">无法对比这几份草稿，保存已暂停。请先复制正文，再重新打开本章。</p>;
  return (
    <Comparison
      {...props}
      conflict={conflict}
      view={view}
      error={state.error !== null && conflict.reason !== "competition"}
    />
  );
}
