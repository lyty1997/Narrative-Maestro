/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：让本章意图使用精确规则查询、同一编辑期及既有保存和冲突控制器。
 */

"use client";

import { AuthorIntentListSchema, type RuleResource } from "@narrative-maestro/shared";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import * as React from "react";
import { waitForOperation } from "../../api/operation-utils.ts";
import { captureChapterFailure } from "../chapters/chapter-request.ts";
import type { EditorSidebarProps } from "../editor/editor-sidebar.ts";
import { cachedOutlineTree } from "../outline/tree-refresh.ts";
import { submitRulePatch } from "../rules/patch-api.ts";
import { createRuleSelectionSession, type RuleSelectionSession } from "../rules/selection-session.ts";
import { precedingChapterRuleRead, useExactRule } from "../rules/use-rule-list.ts";
import { linksAvailable } from "./intent-fields.ts";

function bindIntents(
  client: QueryClient,
  initial: Readonly<RuleResource>,
  current: () => Readonly<RuleResource> | undefined,
  access: () => EditorSidebarProps
): RuleSelectionSession {
  const session: RuleSelectionSession = createRuleSelectionSession(initial, client, current, {
    async execute(projectId, ruleId, body, context, assertActive) {
      const report = captureChapterFailure(client, access().chapter.id.toLowerCase());
      const submitted = AuthorIntentListSchema.parse(body.hook_design?.["author_intents"] ?? []);
      try {
        return await submitRulePatch(projectId, ruleId, body, context, (stage) => {
          if (stage !== "sending") assertActive(stage);
          // CSRF 预取和唯一一次刷新期间也可能失锁、换章或大纲失效。
          const live = access();
          if (
            live.signal.aborted ||
            !live.writable ||
            !live.canWrite() ||
            !session.canWrite() ||
            !linksAvailable(projectId, cachedOutlineTree(client, projectId), submitted)
          )
            throw new DOMException("本章编辑权或规则已变化。", "AbortError");
          if (stage === "sending") assertActive(stage);
        });
      } catch (error) {
        report(error);
        throw error;
      }
    }
  });
  return session;
}

interface IntentBinding {
  readonly signal: AbortSignal;
  readonly refresh: () => void;
  readonly session: RuleSelectionSession | null;
  readonly openedAt: number | null;
  readonly failed: boolean;
}

interface IntentRead {
  readonly binding: IntentBinding | null;
  readonly current: Readonly<RuleResource> | null;
  readonly reading: boolean;
  readonly paused: boolean;
  readonly error: unknown;
}

export function useIntentRule(access: EditorSidebarProps): IntentRead {
  const client = useQueryClient();
  const { chapter, signal } = access;
  const latest = React.useRef(access);
  React.useLayoutEffect(() => {
    latest.current = access;
  });
  const query = useExactRule(
    chapter.project_id.toLowerCase(),
    chapter.chapter_number,
    chapter.volume_id.toLowerCase()
  );
  const { refetch, readCurrentRules } = query;
  const [owner, bind] = React.useState<IntentBinding | null>(null);

  React.useLayoutEffect(() => {
    if (signal.aborted) return;
    const lifetime = new AbortController();
    let session: RuleSelectionSession | null = null;
    let openedAt: number | null = null;
    let pending = false;
    const current = () => (lifetime.signal.aborted ? undefined : readCurrentRules()?.[0]);
    const read = async (): Promise<void> => {
      // refetch 可以复用更早的在途 GET。让共享读取自行结算，接手后再核实一轮。
      const prior = precedingChapterRuleRead(client, latest.current.chapter);
      if (prior) await waitForOperation(Promise.allSettled([prior]), lifetime.signal);
      lifetime.signal.throwIfAborted();
      const result = await refetch({ cancelRefetch: false });
      if (!result.isSuccess) throw result.error;
    };
    const refresh = (): void => {
      if (lifetime.signal.aborted || pending) return;
      pending = true;
      // 每次接手都要有本次打开后的读取证明，不能在 15 秒缓存窗口内沿用前一页的版本。
      void read()
        .then(() => {
          if (lifetime.signal.aborted) return;
          const rule = current();
          if (rule && !session) {
            session = bindIntents(client, rule, current, () => latest.current);
            openedAt = rule.revision;
          } else session?.sync(true);
          bind({ signal, refresh, session, openedAt, failed: false });
        })
        .catch(() => {
          if (!lifetime.signal.aborted) bind({ signal, refresh, session, openedAt, failed: true });
        })
        .finally(() => {
          pending = false;
        });
    };
    const stop = (): void => {
      lifetime.abort();
      session?.dispose();
    };
    signal.addEventListener("abort", stop, { once: true });
    refresh();
    return () => {
      signal.removeEventListener("abort", stop);
      stop();
    };
  }, [client, signal, refetch, readCurrentRules]);

  const binding = owner?.signal === signal && !signal.aborted ? owner : null;
  React.useLayoutEffect(() => {
    binding?.session?.sync();
  }, [binding, query.rule, query.status, query.fetchStatus]);
  return {
    binding,
    current:
      binding && !binding.failed && query.isSuccess && query.fetchStatus === "idle" ? query.rule : null,
    error: query.error,
    reading: !binding || query.isFetching,
    paused: query.fetchStatus === "paused"
  };
}
