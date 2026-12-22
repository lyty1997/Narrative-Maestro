"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：复用通用只读对话框展示 Rule 冲突与显式加载动作。
 */

import * as React from "react";

import { ConflictDialog } from "../../ui/conflict-dialog.tsx";
import type { AppStateAction } from "../../ui/app-state-model.ts";
import type { RuleConflictController, RuleConflictEvidence } from "./conflict-controller.ts";
import { planSummary } from "./plan-text.ts";
import { rulePatchFormFromRule, type RulePatchForm } from "./patch-draft.ts";

function formatSnapshot(revision: number, form: RulePatchForm): string {
  return `第 ${revision} 版\n${planSummary(form)}`;
}
function localSnapshot(evidence: RuleConflictEvidence): string {
  return formatSnapshot(evidence.attempt.base.revision, evidence.attempt.form);
}

export function RuleConflictView({
  controller,
  allowLoad = true
}: Readonly<{ controller: RuleConflictController; allowLoad?: boolean }>): React.ReactNode {
  const state = React.useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  );
  const [copyErrorAt, setCopyErrorAt] = React.useState<Readonly<{
    generation: number;
    dialogVersion: number;
  }> | null>(null);
  const mounted = React.useRef(false);
  const copySequence = React.useRef(0);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  if (state.kind === "failed_closed") {
    return <p role="alert">无法对比这份安排的两个版本，保存已暂停。</p>;
  }
  if (state.kind !== "conflict") return null;
  if (!state.open) {
    return (
      <button
        type="button"
        onClick={() => {
          setCopyErrorAt(null);
          controller.open();
        }}
      >
        对比章节安排
      </button>
    );
  }
  const local = localSnapshot(state.evidence);
  const copyError =
    copyErrorAt?.generation === state.generation && copyErrorAt.dialogVersion === state.dialogVersion;
  const markCopyError = (attempt: number): void => {
    if (copySequence.current === attempt)
      setCopyErrorAt({ generation: state.generation, dialogVersion: state.dialogVersion });
  };
  const actions: readonly AppStateAction[] = [
    {
      kind: "action",
      id: "copy-local",
      label: "复制我的修改",
      intent: "secondary",
      onSelect: () => {
        const attempt = ++copySequence.current;
        setCopyErrorAt(null);
        let clipboard: unknown;
        let writeText: unknown;
        try {
          clipboard = Reflect.get(navigator, "clipboard");
          if (typeof clipboard !== "object" || clipboard === null) {
            markCopyError(attempt);
            return;
          }
          writeText = Reflect.get(clipboard, "writeText");
        } catch {
          markCopyError(attempt);
          return;
        }
        if (typeof writeText !== "function") {
          markCopyError(attempt);
          return;
        }
        void Promise.resolve()
          .then(() => {
            const result: unknown = Reflect.apply(writeText, clipboard, [local]);
            return result;
          })
          .catch(() => {
            const current = controller.getSnapshot();
            if (
              mounted.current &&
              current.kind === "conflict" &&
              current.open &&
              current.generation === state.generation &&
              current.dialogVersion === state.dialogVersion
            )
              markCopyError(attempt);
          });
      }
    },
    {
      kind: "action",
      id: "later",
      label: "稍后处理",
      intent: "secondary",
      onSelect: () => {
        controller.dismiss(state.generation, state.dialogVersion);
      }
    },
    ...(allowLoad
      ? [
          {
            kind: "action" as const,
            id: "load-current",
            label: "打开最新版本",
            intent: "primary" as const,
            onSelect: () => {
              controller.loadCurrent(state.generation, state.dialogVersion);
            }
          }
        ]
      : [])
  ];
  return (
    <>
      <ConflictDialog
        model={{
          kind: "conflict",
          title: "这份安排有两个版本",
          description: copyError
            ? "复制失败。请选中你写的内容手动复制，再打开最新版本。"
            : "另一处保存了新版本。打开最新版本会替换本页的修改，你可以先复制想保留的内容。",
          localSnapshot: { kind: "text", label: "我写的内容", content: local },
          serverSnapshot: {
            kind: "text",
            label: "另一处保存的版本",
            content: formatSnapshot(
              state.evidence.current.revision,
              rulePatchFormFromRule(state.evidence.current)
            )
          },
          actions
        }}
        onDismiss={() => {
          controller.dismiss(state.generation, state.dialogVersion);
        }}
      />
    </>
  );
}
