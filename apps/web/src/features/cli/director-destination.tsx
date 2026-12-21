"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在同一份 Director 历史下面明确选择提问对象，分别保留站内草稿和各次授权的追问。
 */

import * as React from "react";
import { DirectorMessageCreateRequestSchema, type CliBoundGrant } from "@narrative-maestro/shared";
import type { DirectorHistoryQuery } from "../director/use-director-history.ts";
import { changed, useExternalQuestions } from "./use-external-questions.ts";
import styles from "../director/director-chat.module.css";

import { pairName } from "./pair-preview.tsx";
function grantName(grant: CliBoundGrant): string {
  const time = new Date(grant.created_at).toLocaleTimeString("zh-CN", { hour12: false });
  return pairName(grant.binding) + " · " + time + " 授权" + (grant.pending_turn ? " · 有提问" : "");
}

interface Props {
  projectId: string;
  history: DirectorHistoryQuery;
  children: React.ReactNode;
}
export function DirectorDestination({ projectId, history, children }: Props): React.ReactElement {
  const [id, setId] = React.useState("");
  const [drafts, setDrafts] = React.useState<Record<string, string>>({});
  const field = React.useId();
  const refresh = useExternalQuestions(projectId);
  const grant = refresh.grants.find((g) => g.grant_id === id);
  const pending = grant?.pending_turn;
  const revision = history.history?.conversationRevision;
  const retry = refresh.uncertain !== null;
  const busy = refresh.busy || refresh.saving || history.isFetching;
  const stale = pending && revision !== undefined && pending.expected_revision < revision;
  const draft = drafts[id] ?? "";
  const valid = DirectorMessageCreateRequestSchema.shape.content.safeParse(draft).success;
  const disabled =
    busy ||
    refresh.readError ||
    !!history.error ||
    !grant ||
    revision === undefined ||
    (!retry && ((!!pending && !stale) || !valid));
  function read() {
    refresh.clearError();
    void refresh.reload();
    void history.refetch().catch(() => undefined);
  }
  async function submit() {
    if (disabled) return;
    if (await refresh.send(grant, revision, draft)) {
      setDrafts((previous) => ({ ...previous, [id]: "" }));
      void history.refetch().catch(() => undefined);
    }
  }
  return (
    <>
      <div className={styles["destination"]}>
        <label>
          提问对象
          <select
            value={id}
            disabled={refresh.saving || retry}
            onChange={(event) => {
              refresh.clearError();
              setId(event.target.value);
            }}
          >
            <option value="">站内 Director</option>
            {id && !grant ? <option value={id}>原外部授权已不可用</option> : null}
            {refresh.grants.map((item) => (
              <option key={item.grant_id} value={item.grant_id}>
                {grantName(item)}
                {refresh.grants.some(
                  (g) =>
                    g.grant_id !== item.grant_id && g.created_at.slice(0, 19) === item.created_at.slice(0, 19)
                )
                  ? " · " + item.grant_id.slice(-6)
                  : ""}
              </option>
            ))}
          </select>
        </label>
        <button type="button" disabled={busy} onClick={read}>
          刷新问答
        </button>
        {refresh.next ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void refresh.reload(true);
            }}
          >
            更早的授权
          </button>
        ) : null}
      </div>
      {refresh.readError ? (
        <p className={styles["notice"]} role="alert">
          暂时读不到外部授权，请刷新问答。
        </p>
      ) : null}
      {!id && refresh.grants.some((g) => g.pending_turn) ? (
        <p className={styles["readOnly"]}>外部助手有待核对的问题，选择对应授权即可查看。</p>
      ) : null}
      {id ? (
        <form
          className={styles["composer"]}
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          {pending ? (
            <div className={styles["pending"]} role="status">
              <strong>{stale ? changed : "等外部助手回答"}</strong>
              <p>{pending.content}</p>
              {stale ? (
                <button
                  type="button"
                  disabled={!!draft || retry}
                  onClick={() => {
                    setDrafts((previous) => ({ ...previous, [id]: pending.content }));
                  }}
                >
                  放回输入框
                </button>
              ) : null}
            </div>
          ) : null}
          {!grant && !refresh.busy ? (
            <p role="status">暂时无法使用这次授权。请核对授权或重新配对，问题会留在这里。</p>
          ) : null}
          {refresh.error ? <p role="alert">{refresh.error}</p> : null}
          {retry && !refresh.saving ? (
            <button type="button" onClick={refresh.stopConfirming}>
              停止核对，保留原文
            </button>
          ) : null}
          <label htmlFor={field}>问外部助手</label>
          <textarea
            id={field}
            placeholder="把想追问的部分写在这里…"
            rows={3}
            value={draft}
            readOnly={retry || refresh.saving}
            maxLength={4000}
            onChange={(event) => {
              const content = event.target.value;
              setDrafts((previous) => ({ ...previous, [id]: content }));
            }}
          />
          <div className={styles["composerFooter"]}>
            <span>只发给选中的助手。请在外部助手里继续，再回来刷新问答。</span>
            <button className={styles["send"]} type="submit" disabled={disabled}>
              {refresh.saving ? "正在确认…" : retry ? "核对原问题" : "交给外部助手"}
            </button>
          </div>
        </form>
      ) : (
        children
      )}
    </>
  );
}
