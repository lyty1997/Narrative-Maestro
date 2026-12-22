"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：展示大纲叶子删除确认及未知结果的同身份继续入口。
 */

import type { OutlineTreeNodeResource } from "@narrative-maestro/shared";
import * as React from "react";

import { presentApiError } from "../../api/errors.ts";
import type { OutlineDeleteController } from "./delete-controller.ts";

export function OutlineDeleteAction({
  controller,
  node,
  disabled = false
}: Readonly<{
  controller: OutlineDeleteController;
  node: OutlineTreeNodeResource | null;
  disabled?: boolean;
}>): React.ReactNode {
  const state = React.useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot
  );
  const [confirming, setConfirming] = React.useState(false);
  const leaf = node !== null && node.id === controller.outlineId && node.children.length === 0;
  const failure = state.kind === "failed_closed" ? presentApiError(state.error) : null;
  if (state.kind === "ready" && !leaf) return null;
  return (
    <section aria-label="删除大纲段落">
      {state.kind === "ready" ? (
        <>
          {state.error !== null ? <p role="alert">{presentApiError(state.error).message}</p> : null}
          {confirming && node !== null ? (
            <div role="group" aria-label="确认删除段落">
              <p>确定删除“{node.title}”吗？其他段落会保留。</p>
              <button
                type="button"
                disabled={disabled}
                onClick={() => {
                  if (!disabled) void controller.confirm(node);
                }}
              >
                确认删除
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirming(false);
                }}
              >
                取消
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                if (!disabled) setConfirming(true);
              }}
            >
              删除段落
            </button>
          )}
        </>
      ) : null}
      {state.kind === "submitting" || state.kind === "reconciling" ? <p>正在确认删除结果…</p> : null}
      {state.kind === "settlement_pending" ? (
        <>
          <p>还不能确定这段大纲是否已删除，请查看删除结果。</p>
          {state.current === null ? (
            <p role="alert">{presentApiError(state.readError).message}</p>
          ) : (
            <p>
              大纲里还有“{state.current.title}”（第 {state.current.revision} 版）。
            </p>
          )}
          <button type="button" onClick={() => void controller.checkAgain()}>
            刷新
          </button>
          {state.current !== null ? (
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                if (!disabled) void controller.continueDelete();
              }}
            >
              查看删除结果
            </button>
          ) : null}
        </>
      ) : null}
      {state.kind === "has_children" ? (
        <>
          <p role="alert">这段大纲里还有其他段落，请先删除里面的段落。</p>
          {state.readError !== null ? <p role="alert">大纲未能更新，请重新加载。</p> : null}
          <button
            type="button"
            onClick={() => {
              setConfirming(false);
              controller.resetAfterChildren();
            }}
          >
            返回
          </button>
        </>
      ) : null}
      {state.kind === "conflict" ? <p role="alert">这段大纲已在另一处修改，请先对比两个版本。</p> : null}
      {state.kind === "failed_closed" ? (
        <>
          <p role="alert">
            {failure?.errorCode === "outline.not_found"
              ? failure.message
              : "还不能确认删除结果，请重新打开这段大纲。"}
          </p>
          {state.readError != null ? <p role="alert">暂时看不到更新后的大纲，请重新加载。</p> : null}
        </>
      ) : null}
      {state.kind === "succeeded" ? (
        <>
          <p>{state.refreshError === null ? "这段内容已从大纲中移除。" : "段落已删除。"}</p>
          {state.refreshError !== null ? <p role="alert">段落已删除，正在更新大纲。</p> : null}
        </>
      ) : null}
    </section>
  );
}
