"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：本人核对及撤回历史书目许可，不再签发书目访问权。
 */

import * as React from "react";
import { type CliBoundCatalogGrant } from "@narrative-maestro/shared";
import { presentApiError } from "../../api/errors.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { catalogBooks, catalogPage, saveCatalog, type BookChoice } from "./catalog-api.ts";
import { CliLauncher, useGrantClocks } from "./launcher.tsx";
import { announceGrantChange, cliMutation, type CliLifetime } from "./lifetime.ts";
import type { CliMutation } from "./api.ts";
import { pairName } from "./pair-preview.tsx";
import styles from "./assistant.module.css";

const states = { active: "旧版记录", revoked: "已收回", expired: "已到期", session_ended: "登录已结束" };
const when = (at: string) =>
  new Date(at).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "medium", hour12: false });
type Change = string;
function CatalogDialog({ owner }: { owner: CliLifetime }): React.ReactElement {
  const clocks = useGrantClocks();
  const dialog = React.useRef<HTMLDialogElement>(null);
  const [books, setBooks] = React.useState<BookChoice[] | null>(null);
  const [unavailable, setUnavailable] = React.useState(false);
  const [grants, setGrants] = React.useState<CliBoundCatalogGrant[]>([]);
  const [next, setNext] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(true);
  const [error, setError] = React.useState("");
  const saving = React.useRef(false);
  const pending = React.useRef<{ input: Change; operation: CliMutation } | null>(null);
  const refresh = React.useCallback(
    async (cursor: string | null, signal: AbortSignal) => {
      try {
        owner.check();
        const page = await catalogPage(
          cursor,
          createQueryOperationContextOwner()(AbortSignal.any([signal, AbortSignal.timeout(15000)]))
        );
        signal.throwIfAborted();
        owner.check();
        setGrants((old) =>
          cursor
            ? [...old, ...page.items.filter((g) => !old.some((p) => p.grant_id === g.grant_id))]
            : page.items
        );
        setNext(page.next);
        setError("");
      } catch (reason) {
        if (!signal.aborted)
          setError(presentApiError(reason).message + " 请重新打开「允许查找书名」查看书目。");
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    },
    [owner]
  );
  React.useEffect(() => {
    const element = dialog.current;
    const controller = new AbortController();
    const signal = AbortSignal.any([owner.signal, controller.signal]);
    element?.showModal();
    void refresh(null, signal);
    void catalogBooks(AbortSignal.any([signal, AbortSignal.timeout(20000)])).then(
      (rows) => {
        if (!signal.aborted) setBooks(rows);
      },
      () => {
        if (!signal.aborted) setUnavailable(true);
      }
    );
    return () => {
      controller.abort();
      element?.close();
    };
  }, [owner, refresh]);
  const change = async (input: Change) => {
    if (saving.current || busy) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      const operation = cliMutation(
        owner,
        "cli.catalog.revoke",
        pending.current?.input === input ? pending.current.operation : undefined
      );
      pending.current = { input, operation };
      const result = await saveCatalog(input, operation, false);
      owner.check();
      pending.current = null;
      setGrants((old) => old.map((g) => (g.grant_id === input ? { ...g, ...result } : g)));
      if (!owner.signal.aborted) announceGrantChange("catalog", input);
    } catch (reason) {
      if (!owner.signal.aborted) {
        const detail = presentApiError(reason);
        setError(
          detail.kind === "api_error"
            ? detail.message
            : "还无法确认修改结果，请重新打开「允许查找书名」查看。"
        );
      }
    } finally {
      saving.current = false;
      if (!owner.signal.aborted) setBusy(false);
    }
  };
  const close = () => {
    if (!saving.current) owner.close();
  };
  const titles = new Map(books?.map((b) => [b.id, b.title]));
  return (
    <dialog
      aria-label="历史书目许可"
      className={styles["dialog"]}
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <header className={styles["header"]}>
        <div>
          <span>外部助手 · 书目许可</span>
          <h2>历史书目许可</h2>
        </div>
        <button type="button" onClick={close} disabled={busy}>
          关闭
        </button>
      </header>
      <div className={styles["body"]}>
        <div className={styles["stack"]}>
          {unavailable ? <p role="alert">书名加载失败。你仍可收回之前的授权。</p> : null}
          <p>书目许可已停用。助手只能看到当前设备已获授权的作品。请进入具体作品管理分享。</p>
          {grants.length ? (
            <>
              {clocks.uncertain ? <p role="status">暂时无法确认分享期限，请重新打开核对。</p> : null}
              {grants.map(clocks.current).map((g) => (
                <article key={g.grant_id} className={styles["grant"]}>
                  <h3>
                    {states[g.state]} · {when(g.created_at)}
                  </h3>
                  <p>{pairName(g.binding)}</p>
                  <ul className={styles["choices"]}>
                    {g.project_ids.map((id) => (
                      <li key={id}>{titles.get(id) ?? (books ? "已无法访问的作品" : "暂时无法显示书名")}</li>
                    ))}
                  </ul>
                  <p>原截止时间 {when(g.expires_at)}</p>
                  {g.state === "active" ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        void change(g.grant_id);
                      }}
                    >
                      收回书目许可
                    </button>
                  ) : null}
                </article>
              ))}
              {next ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    void refresh(next, owner.signal);
                  }}
                >
                  查看更多许可
                </button>
              ) : null}
            </>
          ) : null}
          {busy ? <p role="status">正在核对书目许可…</p> : null}
          {error ? (
            <p className={styles["warning"]} role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </div>
    </dialog>
  );
}
export function CatalogAssistant(): React.ReactElement {
  return (
    <CliLauncher label="历史书目许可" scope="catalog">
      {(owner) => <CatalogDialog owner={owner} />}
    </CliLauncher>
  );
}
