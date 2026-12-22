"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：复用通用只读对话框展示大纲冲突与显式加载动作。
 */

import * as React from "react";

import { ConflictDialog } from "../../ui/conflict-dialog.tsx";
import type { AppStateAction } from "../../ui/app-state-model.ts";
import type { OutlineConflictController, OutlineConflictEvidence } from "./conflict-controller.ts";
import { outlinePatchFormFromNode, type OutlinePatchForm } from "./patch-draft.ts";

function formatSnapshot(revision: number, form: OutlinePatchForm): string {
  return [
    `版本：${revision}`,
    `标题：${form.title}`,
    `正文：\n${form.body}`,
    `排列顺序：${form.order_index}`
  ].join("\n");
}

function localSnapshot(evidence: OutlineConflictEvidence): string {
  if (evidence.kind === "patch") {
    return formatSnapshot(evidence.attempt.base.revision, evidence.attempt.form);
  }
  return `准备删除的段落\n\n${formatSnapshot(evidence.operation.base.revision, evidence.operation.form)}`;
}

export function OutlineConflictView({
  controller,
  allowLoad = true
}: Readonly<{ controller: OutlineConflictController; allowLoad?: boolean }>): React.ReactNode {
  const state = React.useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  );
  const [copyError, setCopyError] = React.useState(false);
  const mounted = React.useRef(false);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  if (state.kind === "failed_closed") {
    return <p role="alert">无法对比这段大纲的两个版本，保存已暂停。</p>;
  }
  if (state.kind !== "conflict") return null;
  if (!state.open) {
    return (
      <button
        type="button"
        onClick={() => {
          setCopyError(false);
          controller.open();
        }}
      >
        查看大纲冲突
      </button>
    );
  }
  const local = localSnapshot(state.evidence);
  const actions: readonly AppStateAction[] = [
    {
      kind: "action",
      id: "copy-local",
      label: "复制我的修改",
      intent: "secondary",
      onSelect: () => {
        setCopyError(false);
        let clipboard: unknown;
        let writeText: unknown;
        try {
          clipboard = Reflect.get(navigator, "clipboard");
          if (typeof clipboard !== "object" || clipboard === null) {
            setCopyError(true);
            return;
          }
          writeText = Reflect.get(clipboard, "writeText");
        } catch {
          setCopyError(true);
          return;
        }
        if (typeof writeText !== "function") {
          setCopyError(true);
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
              setCopyError(true);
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
          title: "这段大纲有两个版本",
          description: copyError
            ? "复制失败。请选中你写的内容手动复制，再打开最新版本。"
            : "另一处保存了新版本。打开最新版本会替换本页的修改，你可以先复制想保留的内容。",
          localSnapshot: { kind: "text", label: "我写的内容", content: local },
          serverSnapshot: {
            kind: "text",
            label: "另一处保存的版本",
            content: formatSnapshot(
              state.evidence.current.revision,
              outlinePatchFormFromNode(state.evidence.current)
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
