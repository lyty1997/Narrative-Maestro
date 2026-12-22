/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：显示本地备份和云端确认的不同状态，结果未知时仅允许重新核实。
 */

"use client";

import * as React from "react";
import { presentApiError } from "../../api/errors.ts";
import { QueryReadTimeoutError } from "../../api/query-cache.ts";
import { ErrorReferences } from "../../ui/app-error-state.tsx";
import type { DraftSync } from "./draft-sync.ts";
import styles from "./editor.module.css";
import { sameBasis } from "./startup.ts";
import type { SyncState } from "./sync-state.ts";

function label(state: SyncState): string {
  switch (state.kind) {
    case "stopped":
      return state.uncertain ? "编辑已暂停，还不能确定上次修改是否已保存。" : "已停止编辑。";
    case "conflict":
      return "版本有冲突，已暂停自动保存。";
    case "failed":
      return "未能保存。请先复制正文，再重新打开本章。";
    case "checking":
      return "正在查看草稿是否已保存…";
    case "unknown":
      return "还不能确定草稿是否已保存，自动保存已暂停。";
    case "saving":
      return "正在保存草稿…";
    case "ready": {
      if (!state.dirty)
        return state.snapshot.draft.has_unpublished_draft
          ? "草稿已保存到作品。"
          : state.snapshot.published === null
            ? "还没有工作稿。开始输入后会自动保存。"
            : "当前为正式版。";
      const work = state.snapshot.local?.working;
      if (
        !state.localFailure &&
        work &&
        work.content === state.edit?.content &&
        sameBasis(work, state.snapshot.baseline)
      )
        return "已在本机备份，等待同步。";
      return "有尚未保存的修改。";
    }
  }
}

export function SyncStatus({ sync }: Readonly<{ sync: DraftSync }>): React.ReactElement {
  const state = React.useSyncExternalStore(sync.subscribe, sync.getSnapshot, sync.getSnapshot);
  const failure = state.kind === "stopped" ? null : state.error;
  const error =
    failure instanceof QueryReadTimeoutError
      ? { message: "暂时无法确认草稿是否已保存。", references: [] }
      : failure
        ? presentApiError(failure)
        : null;
  return (
    <div className={styles["main"]}>
      <span role="status">
        {label(state)}
        {state.kind !== "stopped" && state.localFailure ? " 本机备份失败。" : null}
      </span>
      {error ? (
        <div role="alert">
          {error.message}
          <ErrorReferences references={error.references} />
        </div>
      ) : null}
      {state.kind === "unknown" ? (
        <button type="button" onClick={() => void sync.check()}>
          查看保存结果
        </button>
      ) : null}
    </div>
  );
}
