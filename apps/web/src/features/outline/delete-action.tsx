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
    <section aria-label="删除大纲节点">
      {state.kind === "ready" ? (
        <>
          {state.error !== null ? <p role="alert">{presentApiError(state.error).message}</p> : null}
          {confirming && node !== null ? (
            <div role="group" aria-label="确认删除叶子节点">
              <p>确定删除“{node.title}”吗？此操作只删除该叶子节点。</p>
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
              删除节点
            </button>
          )}
        </>
      ) : null}
      {state.kind === "submitting" || state.kind === "reconciling" ? <p>正在确认删除结果…</p> : null}
      {state.kind === "settlement_pending" ? (
        <>
          <p>删除结果尚未确认；继续确认会复用原操作身份。</p>
          {state.current === null ? (
            <p role="alert">{presentApiError(state.readError).message}</p>
          ) : (
            <p>
              权威树中仍存在“{state.current.title}”，revision {state.current.revision}。
            </p>
          )}
          <button type="button" onClick={() => void controller.checkAgain()}>
            重新读取
          </button>
          {state.current !== null ? (
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                if (!disabled) void controller.continueDelete();
              }}
            >
              继续确认删除
            </button>
          ) : null}
        </>
      ) : null}
      {state.kind === "has_children" ? (
        <>
          <p role="alert">该节点已有子节点，请自底向上删除。</p>
          {state.readError !== null ? <p role="alert">权威树刷新失败，请重新读取。</p> : null}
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
      {state.kind === "conflict" ? <p role="alert">节点已发生版本冲突，请先查看服务端版本。</p> : null}
      {state.kind === "failed_closed" ? (
        <>
          <p role="alert">
            {failure?.errorCode === "outline.not_found"
              ? failure.message
              : "删除结果无法安全确认，请重新查看节点。"}
          </p>
          {state.readError != null ? <p role="alert">权威树刷新失败，请重新读取大纲。</p> : null}
        </>
      ) : null}
      {state.kind === "succeeded" ? (
        <>
          <p>{state.refreshError === null ? "节点已不在活动树中。" : "删除请求已确认。"}</p>
          {state.refreshError !== null ? <p role="alert">删除已确认，但权威树刷新尚未完成。</p> : null}
        </>
      ) : null}
    </section>
  );
}
