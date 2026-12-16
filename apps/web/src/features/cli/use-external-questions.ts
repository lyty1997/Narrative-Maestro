/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将外部提问绑定在当前登录、明确选定的授权和对话版本，回执不明时仅重试原问题。
 */

import * as React from "react";
import { createUuidV7, type CliListedGrant } from "@narrative-maestro/shared";
import { presentApiError } from "../../api/errors.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { grantPage, askExternalDirector, type CliMutation } from "./api.ts";
import { beginCliLifetime, cliMutation, grantChangeEvent, type CliLifetime } from "./lifetime.ts";

interface Attempt {
  grantId: string;
  body: Parameters<typeof askExternalDirector>[2];
  operation: CliMutation;
}
export const changed = "对话已有更新，请先看看新消息。";

export function useExternalQuestions(projectId: string) {
  const [grants, setGrants] = React.useState<CliListedGrant[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [readError, setReadError] = React.useState(false);
  const [error, setError] = React.useState("");
  const [uncertain, setUncertain] = React.useState<Attempt | null>(null);
  const [next, setNext] = React.useState<string | null>(null);
  const ref = React.useRef<CliLifetime | null>(null);
  const reading = React.useRef<AbortController | null>(null);
  const sending = React.useRef(false);
  const [saving, setSaving] = React.useState(false);

  // 刷新时重建已经浏览的页，避免因新授权挤到下一页而切换接收方。
  const depth = React.useRef(1);
  const reload = React.useCallback(
    async (more = false) => {
      const owner = ref.current;
      if (!owner || owner.signal.aborted) return;
      reading.current?.abort();
      const current = new AbortController();
      reading.current = current;
      const signal = AbortSignal.any([current.signal, owner.signal]);
      setBusy(true);
      try {
        const visible: CliListedGrant[] = [];
        let cursor: string | null = null;
        const seen = new Set<string>();
        const pages = depth.current + (more ? 1 : 0);
        let count = 0;
        do {
          owner.check();
          const page = await grantPage(
            projectId,
            cursor,
            createQueryOperationContextOwner()(AbortSignal.any([signal, AbortSignal.timeout(20000)]))
          );
          signal.throwIfAborted();
          visible.push(...page.items.filter((g) => g.director_chat && g.state === "active"));
          cursor = page.next;
          count++;
          if (cursor) {
            if (seen.has(cursor)) throw new Error("授权列表未推进");
            seen.add(cursor);
          }
        } while (cursor && count < pages);
        depth.current = count;
        setNext(cursor);
        setGrants(visible);
        setReadError(false);
      } catch {
        if (!signal.aborted) setReadError(true);
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    },
    [projectId]
  );

  React.useEffect(() => {
    const owner = beginCliLifetime();
    ref.current = owner;
    const read = () => {
      void reload();
    };
    const event = grantChangeEvent(projectId);
    window.addEventListener(event, read);
    read();
    return () => {
      window.removeEventListener(event, read);
      owner.close();
      ref.current = null;
    };
  }, [projectId, reload]);

  async function send(grant: CliListedGrant, revision: number, content: string): Promise<boolean> {
    const owner = ref.current;
    if (!owner || sending.current || busy || readError) return false;
    const active = () => !owner.signal.aborted;
    if (!active()) return false;
    if (uncertain && uncertain.grantId !== grant.grant_id) return false;
    sending.current = true;
    setSaving(true);
    setError("");
    try {
      const operation = cliMutation(owner, "cli.director.chat", uncertain?.operation);
      const body = uncertain?.body ?? {
        client_message_id: createUuidV7(),
        basis_id: grant.basis_id,
        expected_revision: revision,
        content: content.trim()
      };
      setUncertain({ grantId: grant.grant_id, body, operation });
      const receipt = await askExternalDirector(projectId, grant.grant_id, body, operation);
      owner.check();
      setUncertain(null);
      // 先显示确认过的提问，再取回最新状态，避免网络断开时再次发出同一轮。
      setGrants((all) =>
        all.map((g) =>
          g.grant_id === grant.grant_id ? { ...g, pending_turn: { ...body, turn_id: receipt.turn_id } } : g
        )
      );
      void reload();
      return true;
    } catch (reason) {
      if (!active()) return false;
      const info = presentApiError(reason);
      if (
        info.kind === "api_error" &&
        info.errorCode !== "request.idempotency_in_progress" &&
        !info.errorCode.startsWith("system.")
      ) {
        setUncertain(null);
        setError(info.errorCode === "director.turn_superseded" ? changed : info.message);
        void reload();
      } else {
        setError("还没确认送达。可以用同一个问题再核对一次。");
      }
      return false;
    } finally {
      sending.current = false;
      if (active()) setSaving(false);
    }
  }
  return {
    busy,
    saving,
    uncertain,
    stopConfirming: () => {
      setUncertain(null);
      setError("已停止核对。原问题仍可能送达，请先刷新问答。");
    },
    error,
    readError,
    next,
    grants,
    reload,
    send,
    clearError: () => {
      setError("");
    }
  };
}
