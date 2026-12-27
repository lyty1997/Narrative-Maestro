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
function questionStatus(grant: CliBoundGrant | undefined, revision: number | undefined) {
  const expected = grant?.pending_turn?.expected_revision;
  if (expected === undefined) return "none";
  if (revision === undefined || expected > revision) return "unknown";
  return expected === revision ? "waiting" : "stale";
}
function grantName(grant: CliBoundGrant, status: ReturnType<typeof questionStatus>): string {
  const time = new Date(grant.created_at).toLocaleTimeString("zh-CN", { hour12: false });
  const suffix = { none: "", waiting: " · 有提问", stale: " · 提问已失效", unknown: " · 请刷新问答" };
  return pairName(grant.binding) + " · " + time + " 授权" + suffix[status];
}

interface Props {
  projectId: string;
  history: DirectorHistoryQuery;
  children: React.ReactNode;
}
export function DirectorDestination({ projectId, history, children }: Props): React.ReactElement {
  const field = React.useId();
  const refresh = useExternalQuestions(projectId);
  const { selected: id, drafts, available } = refresh;
  const grant = available?.grant_id === id ? available : undefined;
  const pending = grant?.pending_turn;
  const revision = history.history?.conversationRevision;
  const retry = refresh.uncertain !== null;
  const busy = refresh.busy || refresh.saving || history.isFetching;
  const status = questionStatus(available, refresh.readError || history.error ? undefined : revision);
  const stale = status === "stale";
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
              refresh.select(event.target.value);
            }}
          >
            <option value="">站内 Director</option>
            {Object.keys({ ...drafts, [id]: "" })
              .filter((key) => key && key !== available?.grant_id && (key === id || drafts[key]))
              .map((key) => (
                <option key={key} value={key}>
                  之前的助手已断开
                </option>
              ))}
            {available ? <option value={available.grant_id}>{grantName(available, status)}</option> : null}
          </select>
        </label>
        <button type="button" disabled={busy} onClick={read}>
          刷新问答
        </button>
      </div>
      {refresh.readError ? (
        <p className={styles["notice"]} role="alert">
          暂时无法显示已授权的助手，请刷新问答。
        </p>
      ) : null}
      {!id && status === "waiting" ? (
        <p className={styles["readOnly"]}>还有问题在等回复。请在「提问对象」中选择对应的外部助手。</p>
      ) : null}
      {!id && stale ? <p className={styles["readOnly"]}>{changed}请重新提问。</p> : null}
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
              <strong>
                {stale
                  ? changed + "请重新提问。"
                  : status === "waiting"
                    ? "等外部助手回答"
                    : "请刷新问答核对当前进度。"}
              </strong>
              <p>{pending.content}</p>
              {stale ? (
                <button
                  type="button"
                  disabled={!!draft || retry}
                  onClick={() => {
                    refresh.write(pending.content);
                  }}
                >
                  放回输入框
                </button>
              ) : null}
            </div>
          ) : null}
          {!grant && !refresh.busy ? (
            <p role="status">暂时联系不上这位助手。问题已保留，请检查授权或重新配对。</p>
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
              refresh.write(content);
            }}
          />
          <div className={styles["composerFooter"]}>
            <span>发送后，去外部助手里继续对话，再点「刷新问答」查看回复。</span>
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
