"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按项目共享同一轮 Director 请求和恢复证据，分开保留主会话和各章尚未确认的输入。
 */

import { useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { IdempotencyKey } from "../../api/idempotency.ts";
import { qk } from "../../api/query-keys.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { useLocalQueryValue } from "../../api/use-local-query-value.ts";
import { visibleDirectorTurns } from "./chat-model.ts";
import {
  EMPTY_DIRECTOR_TURN_SNAPSHOT,
  type DirectorTurnController,
  type DirectorTurnSnapshot
} from "./turn-controller.ts";
import { createProjectDirectorTurnController } from "./turn-ports.ts";

interface ControllerBinding {
  readonly client: QueryClient;
  readonly projectId: string;
  readonly controller: DirectorTurnController;
}

export interface DirectorDraft {
  readonly value: string;
  /** 只用于判断某次确认能否清除当前输入；请求身份仍由 turn owner 持有。 */
  readonly submitted: { readonly key: IdempotencyKey; readonly original: string } | null;
}

export interface DirectorDraftControl {
  readonly value: DirectorDraft | undefined;
  readonly update: (reducer: (current: DirectorDraft | undefined) => DirectorDraft) => void;
}

export const EMPTY_DRAFT: DirectorDraft = Object.freeze({ value: "", submitted: null });

/** 草稿只属于当前 session 和项目；空值也是用户可能主动清除过的状态。 */
export function useSessionDirectorDraft(projectId: string, chapterId?: string): DirectorDraftControl {
  const key = useMemo(
    () => (chapterId ? qk.directorChapterInput(projectId, chapterId) : qk.directorInput(projectId)),
    [projectId, chapterId]
  );
  return useSessionInput<DirectorDraft>(key);
}

/** 站内、章节和外部输入共用会话寿命，只在内存中保存。 */
export function useSessionInput<T>(key: QueryKey) {
  const client = useQueryClient();
  const value = useLocalQueryValue<T | undefined>(key, undefined);
  const update = useCallback(
    (reducer: (current: T | undefined) => T): void => {
      if (isRetiredSessionQueryClient(client)) return;
      const cache = client.getQueryCache();
      const query = cache.build<T>(client, { queryKey: key, gcTime: Infinity });
      if (isRetiredSessionQueryClient(client) || cache.get(query.queryHash) !== query) return;
      const next = reducer(query.state.data);
      if (!isRetiredSessionQueryClient(client) && cache.get(query.queryHash) === query) query.setData(next);
    },
    [client, key]
  );
  return useMemo(() => ({ value, update }), [value, update]);
}

const emptySnapshot = (): DirectorTurnSnapshot => EMPTY_DIRECTOR_TURN_SNAPSHOT;
const noSubscription = (): (() => void) => () => undefined;

/** 租约只在提交后的 effect 获得；StrictMode 重放或项目切换会释放对应旧租约。 */
export function useProjectTurn(projectId: string): {
  readonly controller: DirectorTurnController | null;
  readonly snapshot: DirectorTurnSnapshot;
} {
  const client = useQueryClient();
  const [binding, setBinding] = useState<ControllerBinding | null>(null);
  useEffect(() => {
    const controller = createProjectDirectorTurnController(client, projectId);
    setBinding({ client, projectId, controller });
    return () => {
      void controller.dispose().catch(() => undefined);
    };
  }, [client, projectId]);
  const controller =
    binding?.client === client && binding.projectId === projectId ? binding.controller : null;
  const subscribe = useCallback(
    (listener: () => void) => (controller ? controller.subscribe(listener) : noSubscription()),
    [controller]
  );
  const read = useCallback(() => controller?.getSnapshot() ?? emptySnapshot(), [controller]);
  const snapshot = useSyncExternalStore(subscribe, read, emptySnapshot);
  return { controller, snapshot };
}

export function useSettleDirectorInput(
  snapshot: DirectorTurnSnapshot,
  draftState: DirectorDraft | undefined,
  updateDraft: DirectorDraftControl["update"],
  chapterId?: string
) {
  useEffect(() => {
    for (const { turn } of visibleDirectorTurns(snapshot)) {
      if (turn.intent.body.workspace?.chapter_id !== chapterId) continue;
      const key = turn.intent.key;
      // 历史只证明消息存在，不能证明它属于新 key；只有本轮同步结算能安全清除提交时的草稿。
      if (
        draftState?.submitted?.key === key &&
        turn.status !== "conflict" &&
        turn.settlement?.type === "sync_response" &&
        (turn.view.kind === "pending_reply" || turn.view.kind === "paired")
      ) {
        updateDraft((current) => {
          if (!current || current.submitted?.key !== key) return current ?? EMPTY_DRAFT;
          return {
            value: current.value === current.submitted.original ? "" : current.value,
            submitted: null
          };
        });
      } else if (turn.status === "failed_final" && draftState?.submitted?.key === key) {
        updateDraft((current) =>
          current?.submitted?.key === key ? { ...current, submitted: null } : (current ?? EMPTY_DRAFT)
        );
      }
      if (
        turn === snapshot.turn &&
        draftState === undefined &&
        turn.settlement === null &&
        (turn.status === "retryable" || turn.status === "outcome_unknown" || turn.status === "succeeded")
      ) {
        updateDraft(
          (current) =>
            current ?? {
              value: turn.intent.body.content,
              submitted: { key, original: turn.intent.body.content }
            }
        );
      }
    }
  }, [snapshot, draftState, updateDraft, chapterId]);
}
