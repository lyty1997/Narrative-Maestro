/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将外部提问绑定在当前登录、明确选定的授权和对话版本，回执不明时仅重试原问题。
 */

import * as React from "react";
import { createUuidV7, type CliBoundGrant } from "@narrative-maestro/shared";
import { presentApiError } from "../../api/errors.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { qk } from "../../api/query-keys.ts";
import { useSessionInput } from "../director/use-project-turn.ts";
import { activeGrant, askExternalDirector } from "./api.ts";
import { beginCliLifetime, questionMutation, grantChangeEvent, type QuestionIdentity } from "./lifetime.ts";

interface Attempt {
  grantId: string;
  body: Parameters<typeof askExternalDirector>[2];
  identity: QuestionIdentity;
  original: string;
}
interface ExternalInput {
  selected: string;
  drafts: Record<string, string>;
  uncertain: Attempt | null;
}
const empty: ExternalInput = { selected: "", drafts: {}, uncertain: null };
export const changed = "对话已有更新，请先看看新消息。";

export function useExternalQuestions(projectId: string) {
  const [available, setAvailable] = React.useState<CliBoundGrant>();
  const [busy, setBusy] = React.useState(false);
  const [readError, setReadError] = React.useState(false);
  const [error, setError] = React.useState("");
  const key = React.useMemo(() => qk.directorExternalInput(projectId), [projectId]);
  const { value = empty, update } = useSessionInput<ExternalInput>(key);
  const { selected, drafts, uncertain } = value;
  const ref = React.useRef<ReturnType<typeof beginCliLifetime> | null>(null);
  const reading = React.useRef<AbortController | null>(null);
  const sending = React.useRef(false);
  const [saving, setSaving] = React.useState(false);

  // 提问只允许指向当前单书授权。保留用户选择的原 ID，不能自动把问题转给下一位。
  const reload = React.useCallback(async () => {
    const owner = ref.current;
    if (!owner || owner.signal.aborted) return;
    reading.current?.abort();
    const current = new AbortController();
    reading.current = current;
    const signal = AbortSignal.any([current.signal, owner.signal]);
    setBusy(true);
    try {
      owner.check();
      const currentGrant = await activeGrant(
        projectId,
        createQueryOperationContextOwner()(AbortSignal.any([signal, AbortSignal.timeout(20000)]))
      );
      signal.throwIfAborted();
      owner.check();
      setAvailable(currentGrant?.director_chat ? currentGrant : undefined);
      setReadError(false);
    } catch {
      if (!signal.aborted) setReadError(true);
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }, [projectId]);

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

  function settle(attempt: Attempt, confirmed: boolean) {
    update((state = empty) => {
      if (state.uncertain?.identity.idempotencyKey !== attempt.identity.idempotencyKey) return state;
      const clear = confirmed && state.drafts[attempt.grantId] === attempt.original;
      return {
        ...state,
        uncertain: null,
        drafts: clear ? { ...state.drafts, [attempt.grantId]: "" } : state.drafts
      };
    });
  }

  async function send(grant: CliBoundGrant, revision: number, content: string): Promise<boolean> {
    const owner = ref.current;
    if (!owner || sending.current || busy || readError) return false;
    const active = () => !owner.signal.aborted;
    if (!active()) return false;
    if (
      grant.project_id !== projectId ||
      grant.grant_id !== selected ||
      (uncertain && uncertain.grantId !== grant.grant_id)
    )
      return false;
    sending.current = true;
    setSaving(true);
    setError("");
    let attempt: Attempt | undefined;
    try {
      const operation = questionMutation(owner, uncertain?.identity);
      const body = uncertain?.body ?? {
        client_message_id: createUuidV7(),
        basis_id: grant.basis_id,
        expected_revision: revision,
        content: content.trim()
      };
      const { traceId, idempotencyKey } = operation.context;
      const next = uncertain ?? {
        grantId: grant.grant_id,
        body,
        original: content,
        identity: { epochId: owner.epochId, traceId, idempotencyKey }
      };
      // 发出前先留存，切页取消时仍能用原编号核对。并排视图不能把旧输入当作新请求。
      update((state = empty) => {
        if (
          state.selected !== selected ||
          state.drafts[selected] !== content ||
          state.uncertain !== uncertain
        )
          return state;
        attempt = next;
        return { ...state, uncertain: next };
      });
      if (!attempt) return false;
      const receipt = await askExternalDirector(projectId, grant.grant_id, body, operation);
      owner.check();
      settle(attempt, true);
      // 先显示确认过的提问，再取回最新状态，避免网络断开时再次发出同一轮。
      setAvailable((g) =>
        g?.grant_id === grant.grant_id ? { ...g, pending_turn: { ...body, turn_id: receipt.turn_id } } : g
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
        if (attempt) settle(attempt, false);
        setError(info.errorCode === "director.turn_superseded" ? changed : info.message);
        void reload();
      } else {
        setError("还不确定问题是否送达，请点「核对原问题」。");
      }
      return false;
    } finally {
      sending.current = false;
      if (active()) setSaving(false);
    }
  }
  return {
    selected,
    drafts,
    select: (id: string) => {
      update((state = empty) => (state.uncertain ? state : { ...state, selected: id }));
    },
    write: (content: string) => {
      update((state = empty) =>
        state.uncertain || state.selected !== selected
          ? state
          : { ...state, drafts: { ...state.drafts, [selected]: content } }
      );
    },
    busy,
    saving,
    uncertain,
    stopConfirming: () => {
      if (uncertain) settle(uncertain, false);
      setError("已停止核对。原问题仍可能送达，请先刷新问答。");
    },
    error,
    readError,
    available: available?.project_id === projectId ? available : undefined,
    reload,
    send,
    clearError: () => {
      setError("");
    }
  };
}
