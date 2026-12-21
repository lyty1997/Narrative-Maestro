"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：书目许可只展示书名与更新信息，明确选择当时可见的书，随时独立撤回。
 */

import * as React from "react";
import {
  CliCatalogRequestSchema,
  CliPairCodeSchema,
  type CliCatalogRequest,
  type CliCatalogGrant
} from "@narrative-maestro/shared";
import { presentApiError } from "../../api/errors.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { catalogBooks, catalogPage, saveCatalog, type BookChoice } from "./catalog-api.ts";
import { CliLauncher, useGrantClocks } from "./launcher.tsx";
import { announceGrantChange, cliMutation, type CliLifetime } from "./lifetime.ts";
import type { CliMutation } from "./api.ts";
import styles from "./assistant.module.css";

const states = { active: "允许查找", revoked: "已收回", expired: "已自动收回", session_ended: "登录已结束" };
const when = (at: string) =>
  new Date(at).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "medium", hour12: false });
type Change = CliCatalogRequest | string;
function Picker({
  books,
  busy,
  save,
  cancel
}: {
  books: BookChoice[];
  busy: boolean;
  save: (input: Change) => void;
  cancel: () => void;
}): React.ReactElement {
  const [code, setCode] = React.useState("");
  const [selected, setSelected] = React.useState<string[]>([]);
  const [preview, setPreview] = React.useState<CliCatalogRequest | null>(null);
  const snapshot = CliCatalogRequestSchema.safeParse({ pair_code: code, project_ids: selected });
  const over = snapshot.success && new TextEncoder().encode(JSON.stringify(snapshot.data)).length > 32 * 1024;
  const start = React.useRef<HTMLHeadingElement>(null);
  React.useLayoutEffect(() => {
    if (preview) start.current?.focus();
  }, [preview]);
  if (preview)
    return (
      <div className={styles["stack"]}>
        <h3 ref={start} tabIndex={-1}>
          允许助手找到这 {preview.project_ids.length} 本书？
        </h3>
        <ul className={styles["choices"]}>
          {books
            .filter((book) => preview.project_ids.includes(book.id))
            .map((book) => (
              <li key={book.id}>{book.title}</li>
            ))}
        </ul>
        <p>助手只能查看这些书的书名、编号和更新时间。不会分享原稿、对话或之后新建的书。</p>
        <p className={styles["muted"]}>
          在书目页操作可以继续分享书名。写作和助手查书不会延长这份授权。连续 1 小时没有操作，系统会停止分享。
        </p>
        <div className={styles["buttons"]}>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setPreview(null);
            }}
          >
            返回修改
          </button>
          <button
            type="button"
            disabled={busy}
            className={styles["primary"]}
            onClick={() => {
              save(preview);
            }}
          >
            确认允许查找
          </button>
        </div>
      </div>
    );
  if (!books.length) return <p>先创建一本书，就能选择让外部助手查找哪些书名。</p>;
  return (
    <div className={styles["stack"]}>
      <p>仅分享选中作品的书名、编号和更新时间。原稿和对话仍然保密。</p>
      <label>
        配对码
        <input
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          placeholder="粘贴你刚启动的本机工具显示的码"
          value={code}
          onChange={(e) => {
            setCode(e.target.value.trim());
          }}
        />
      </label>
      {code && !CliPairCodeSchema.safeParse(code).success ? (
        <p role="alert">配对码不完整，请重新复制。</p>
      ) : null}
      <fieldset>
        <legend>允许查找哪些书</legend>
        <label>
          <input
            type="checkbox"
            checked={selected.length === books.length}
            onChange={(e) => {
              setSelected(e.target.checked ? books.map((b) => b.id) : []);
            }}
          />
          勾选当前全部（{books.length} 本）
        </label>
        <div className={styles["choices"]}>
          {books.map((book) => (
            <label key={book.id}>
              <input
                type="checkbox"
                checked={selected.includes(book.id)}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setSelected((old) => (checked ? [...old, book.id] : old.filter((id) => id !== book.id)));
                }}
              />
              {book.title}
            </label>
          ))}
        </div>
        <p>已选 {selected.length} 本。新建的书不会自动加入。</p>
      </fieldset>
      {over ? <p role="alert">这份清单太长，请减少选择后再确认。</p> : null}
      <div className={styles["buttons"]}>
        <button type="button" disabled={busy} onClick={cancel}>
          取消
        </button>
        <button
          type="button"
          disabled={busy || !snapshot.success || over}
          className={styles["primary"]}
          onClick={() => {
            if (snapshot.success) setPreview(snapshot.data);
          }}
        >
          核对书目
        </button>
      </div>
    </div>
  );
}
function CatalogDialog({ owner }: { owner: CliLifetime }): React.ReactElement {
  const clocks = useGrantClocks();
  const dialog = React.useRef<HTMLDialogElement>(null);
  const [books, setBooks] = React.useState<BookChoice[] | null>(null);
  const [unavailable, setUnavailable] = React.useState(false);
  const [grants, setGrants] = React.useState<CliCatalogGrant[]>([]);
  const [next, setNext] = React.useState<string | null>(null);
  const [editing, setEditing] = React.useState(false);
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
        if (!cursor) setEditing(!page.items.length);
        setError("");
      } catch (reason) {
        if (!signal.aborted) setError(presentApiError(reason).message + " 请重新打开核对书目。");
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
        typeof input === "string" ? "cli.catalog.revoke" : "cli.catalog.authorize",
        pending.current?.input === input ? pending.current.operation : undefined
      );
      pending.current = { input, operation };
      const result = await saveCatalog(input, operation);
      owner.check();
      pending.current = null;
      if (typeof input === "string") setGrants((old) => old.map((g) => (g.grant_id === input ? result : g)));
      else {
        setEditing(false);
        await refresh(null, owner.signal);
      }
      if (!owner.signal.aborted) announceGrantChange("catalog", typeof input === "string" ? input : null);
    } catch (reason) {
      if (!owner.signal.aborted) {
        const detail = presentApiError(reason);
        setError(detail.kind === "api_error" ? detail.message : "没有收到确认。请重试，或重新打开核对许可。");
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
      aria-label="允许查找书名"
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
          <h2>允许查找书名</h2>
        </div>
        <button type="button" onClick={close} disabled={busy && editing}>
          关闭
        </button>
      </header>
      <div className={styles["body"]}>
        <div className={styles["stack"]}>
          {unavailable ? <p role="alert">暂时读不到书名，请重新打开。已有许可仍可收回。</p> : null}
          {editing ? (
            books ? (
              <Picker
                books={books}
                busy={busy}
                save={(input) => {
                  void change(input);
                }}
                cancel={() => {
                  if (!grants.length) close();
                  else {
                    setEditing(false);
                    setError("");
                  }
                }}
              />
            ) : !unavailable ? (
              <p role="status">正在查找你的书…</p>
            ) : null
          ) : grants.length ? (
            <>
              <div className={styles["buttons"]}>
                <button
                  type="button"
                  disabled={busy || !books}
                  onClick={() => {
                    setEditing(true);
                    setError("");
                  }}
                >
                  新增书目许可
                </button>
              </div>
              <p className={styles["muted"]}>
                这份许可只用于找书。需要读稿时，请打开选定的书，在「外部助手」中用新码确认。
              </p>
              <p>在书目页操作可以继续分享书名。写作和助手查书不会延长这份授权。</p>
              {clocks.uncertain ? <p role="status">暂时无法确认分享期限，请重新打开核对。</p> : null}
              {grants.map(clocks.current).map((g) => (
                <article key={g.grant_id} className={styles["grant"]}>
                  <h3>
                    {states[g.state]} · {when(g.created_at)}
                  </h3>
                  <ul className={styles["choices"]}>
                    {g.project_ids.map((id) => (
                      <li key={id}>{titles.get(id) ?? (books ? "已不可见的作品" : "暂时无法显示书名")}</li>
                    ))}
                  </ul>
                  {g.state === "active" ? <p>若无新操作，将于 {when(g.expires_at)} 自动收回</p> : null}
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
    <CliLauncher label="允许查找书名" scope="catalog">
      {(owner) => <CatalogDialog owner={owner} />}
    </CliLauncher>
  );
}
