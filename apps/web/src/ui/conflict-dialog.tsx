"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以原生 modal 渲染本地与服务端冲突快照，且仅呈现调用方显式传入并通过校验的解决动作。
 */

import * as React from "react";

import { normalizeExplicitActions, type AppStateAction } from "./app-state-model.ts";
import { AppStateActions } from "./app-state-frame.tsx";
import styles from "./app-state.module.css";

export interface ConflictTextSnapshot {
  readonly kind: "text";
  readonly label: string;
  readonly content: string;
}

export interface ConflictUnavailableSnapshot {
  readonly kind: "unavailable";
  readonly label: string;
  readonly description: string;
}

export type ConflictSnapshot = ConflictTextSnapshot | ConflictUnavailableSnapshot;

export interface ConflictDialogModel {
  readonly kind: "conflict";
  readonly title: string;
  readonly description: string;
  readonly serverSnapshot: ConflictSnapshot;
  readonly localSnapshot: ConflictSnapshot;
  readonly actions?: readonly AppStateAction[];
}

export interface ConflictDialogProps {
  readonly model: ConflictDialogModel;
  readonly onDismiss?: () => void;
  readonly children?: React.ReactNode;
}

interface NormalizedConflictDialogModel {
  readonly kind: "conflict";
  readonly integrity: "verified" | "fallback";
  readonly title: string;
  readonly description: string;
  readonly serverSnapshot: ConflictSnapshot;
  readonly localSnapshot: ConflictSnapshot;
  readonly actions: readonly AppStateAction[];
}

const FALLBACK_CONFLICT_MODEL: NormalizedConflictDialogModel = Object.freeze<NormalizedConflictDialogModel>({
  kind: "conflict",
  integrity: "fallback",
  title: "存在内容冲突",
  description: "无法安全读取冲突详情。请刷新后重新查看；当前不会执行任何写操作。",
  serverSnapshot: {
    kind: "unavailable",
    label: "服务端版本",
    description: "快照不可用"
  },
  localSnapshot: {
    kind: "unavailable",
    label: "本地版本",
    description: "快照不可用"
  },
  actions: []
});

function isBoundedText(value: unknown, maximumLength: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maximumLength;
}

function normalizeSnapshot(value: unknown): ConflictSnapshot | null {
  if (typeof value !== "object" || value === null) return null;
  try {
    const kind: unknown = Reflect.get(value, "kind");
    const label: unknown = Reflect.get(value, "label");
    if (!isBoundedText(label, 80)) return null;
    if (kind === "text") {
      const content: unknown = Reflect.get(value, "content");
      return typeof content === "string" ? { kind, label, content } : null;
    }
    if (kind === "unavailable") {
      const description: unknown = Reflect.get(value, "description");
      return isBoundedText(description, 240) ? { kind, label, description } : null;
    }
  } catch {
    return null;
  }
  return null;
}

export function normalizeConflictDialogModel(model: unknown): NormalizedConflictDialogModel {
  if (typeof model !== "object" || model === null) return FALLBACK_CONFLICT_MODEL;
  try {
    const kind: unknown = Reflect.get(model, "kind");
    const title: unknown = Reflect.get(model, "title");
    const description: unknown = Reflect.get(model, "description");
    const rawServerSnapshot: unknown = Reflect.get(model, "serverSnapshot");
    const rawLocalSnapshot: unknown = Reflect.get(model, "localSnapshot");
    const rawActions: unknown = Reflect.get(model, "actions");
    const serverSnapshot = normalizeSnapshot(rawServerSnapshot);
    const localSnapshot = normalizeSnapshot(rawLocalSnapshot);
    const actions = rawActions === undefined ? [] : normalizeExplicitActions(rawActions);
    if (
      kind !== "conflict" ||
      !isBoundedText(title, 120) ||
      !isBoundedText(description, 400) ||
      serverSnapshot === null ||
      localSnapshot === null
    ) {
      return FALLBACK_CONFLICT_MODEL;
    }
    return {
      kind,
      integrity: actions === null ? "fallback" : "verified",
      title,
      description,
      serverSnapshot,
      localSnapshot,
      actions: actions ?? []
    };
  } catch {
    return FALLBACK_CONFLICT_MODEL;
  }
}

function ConflictSnapshotPanel({ snapshot }: Readonly<{ snapshot: ConflictSnapshot }>): React.ReactNode {
  return (
    <section className={styles["snapshot"]} data-snapshot-kind={snapshot.kind}>
      <h3>{snapshot.label}</h3>
      {snapshot.kind === "text" ? (
        <pre tabIndex={0}>{snapshot.content.length > 0 ? snapshot.content : "（空内容）"}</pre>
      ) : (
        <p>{snapshot.description}</p>
      )}
    </section>
  );
}

export function ConflictDialog({
  model,
  onDismiss,
  children
}: Readonly<ConflictDialogProps>): React.ReactNode {
  const normalized = normalizeConflictDialogModel(model);
  const titleId = React.useId();
  const descriptionId = React.useId();
  const dialogRef = React.useRef<HTMLDialogElement>(null);
  const dismissButtonRef = React.useRef<HTMLButtonElement>(null);
  const previouslyFocusedElementRef = React.useRef<HTMLElement | null>(null);

  const restorePreviousFocus = React.useCallback((): void => {
    const previouslyFocusedElement = previouslyFocusedElementRef.current;
    previouslyFocusedElementRef.current = null;
    if (previouslyFocusedElement?.isConnected === true) previouslyFocusedElement.focus();
  }, []);

  const dismiss = React.useCallback((): void => {
    const dialog = dialogRef.current;
    if (dialog?.open === true) dialog.close();
    restorePreviousFocus();
    if (typeof onDismiss === "function") onDismiss();
  }, [onDismiss, restorePreviousFocus]);

  React.useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;

    const activeElement = document.activeElement;
    previouslyFocusedElementRef.current = activeElement instanceof HTMLElement ? activeElement : null;
    if (!dialog.open) dialog.showModal();
    dismissButtonRef.current?.focus();

    return () => {
      if (dialog.open) dialog.close();
      restorePreviousFocus();
    };
  }, [restorePreviousFocus]);

  return (
    <dialog
      aria-describedby={descriptionId}
      aria-labelledby={titleId}
      aria-modal="true"
      className={styles["dialog"]}
      data-integrity={normalized.integrity}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      ref={dialogRef}
      role="dialog"
    >
      <button
        aria-label="关闭冲突对话框"
        className={styles["dialogDismiss"]}
        onClick={dismiss}
        ref={dismissButtonRef}
        type="button"
      >
        关闭
      </button>
      <div className={styles["dialogHeader"]}>
        <p className={styles["eyebrow"]}>检测到版本冲突</p>
        <h2 className={styles["title"]} id={titleId}>
          {normalized.title}
        </h2>
        <p className={styles["description"]} id={descriptionId}>
          {normalized.description}
        </p>
      </div>
      <div className={styles["snapshotGrid"]}>
        <ConflictSnapshotPanel snapshot={normalized.localSnapshot} />
        <ConflictSnapshotPanel snapshot={normalized.serverSnapshot} />
      </div>
      {/* 仅给已核实且显式提供动作的调用方补充来源、选择和只读比较。 */}
      {normalized.integrity === "verified" && normalized.actions.length > 0 ? children : null}
      {normalized.actions.length === 0 ? (
        <p className={styles["readOnlyNote"]}>当前为只读视图，未提供可执行动作。</p>
      ) : (
        <AppStateActions actions={normalized.actions} />
      )}
    </dialog>
  );
}
