"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在当前书内管理本机助手的配对、核对、重开回读和逐项撤回。
 */

import * as React from "react";
import type { CliGrant, CliGrantRequest, ProjectResource } from "@narrative-maestro/shared";
import { presentApiError } from "../../api/errors.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { useAuthSession } from "../auth/provider.tsx";
import { createGrant, grantPage, revokeGrant, type CliMutation } from "./api.ts";
import { GrantEditor } from "./grant-editor.tsx";
import { Suggestions } from "./suggestions.tsx";
import { beginCliLifetime, cliMutation, type CliLifetime } from "./lifetime.ts";
import { loadMenu, materialKey, materialLabel, scopeText, type SelectionMenu } from "./materials.ts";
import styles from "./assistant.module.css";

function when(value: string): string {
  return new Date(value).toLocaleString("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
}
const stateNames = { active: "已授权", revoked: "已收回", expired: "已到期", session_ended: "原登录已结束" };
interface ProjectProps {
  readonly project: Readonly<ProjectResource>;
}
interface DialogProps extends ProjectProps {
  readonly owner: CliLifetime;
  readonly close: () => void;
}
function ProjectDialog({ project, owner, close }: DialogProps): React.ReactElement {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const [menu, setMenu] = React.useState<SelectionMenu | null>(null);
  const [menuFailed, setMenuFailed] = React.useState(false);
  const [items, setItems] = React.useState<CliGrant[]>([]);
  const [next, setNext] = React.useState<string | null>(null);
  const [editing, setEditing] = React.useState(false);
  const [reading, setReading] = React.useState(false);
  const historyButton = React.useRef<HTMLButtonElement>(null);
  const [error, setError] = React.useState("");
  const [busy, setBusy] = React.useState(true);
  const saving = React.useRef(false);
  const pending = React.useRef<{ input: string | CliGrantRequest; operation: CliMutation } | null>(null);
  const id = project.id;
  const refresh = React.useCallback(
    async (cursor: string | null, signal: AbortSignal): Promise<void> => {
      try {
        owner.check();
        const page = await grantPage(
          id,
          cursor,
          createQueryOperationContextOwner()(AbortSignal.any([signal, AbortSignal.timeout(15000)]))
        );
        signal.throwIfAborted();
        owner.check();
        setItems((old) =>
          cursor === null
            ? page.items
            : [...old, ...page.items.filter((g) => !old.some((a) => a.grant_id === g.grant_id))]
        );
        setNext(page.next);
        if (cursor === null) setEditing(page.items.length === 0);
      } catch (reason) {
        if (!signal.aborted) setError(presentApiError(reason).message + " 请重新打开核对授权。");
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    },
    [id, owner]
  );
  React.useEffect(() => {
    const current = dialog.current;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, owner.signal]);
    current?.showModal();
    void refresh(null, signal);
    void loadMenu(id, AbortSignal.any([signal, AbortSignal.timeout(20000)])).then(
      (options) => {
        if (!signal.aborted) setMenu(options);
      },
      () => {
        if (!signal.aborted) setMenuFailed(true);
      }
    );
    return () => {
      controller.abort();
      current?.close();
    };
  }, [id, owner, refresh]);
  const save = async (input: CliGrantRequest | string): Promise<void> => {
    if (saving.current || busy) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      // 返回编辑后再次核对会生成新快照。仅同一份确认或同一条撤回可重试原操作。
      const operation = cliMutation(
        owner,
        typeof input === "string" ? "cli.grant.revoke" : "cli.grant.create",
        pending.current?.input === input ? pending.current.operation : undefined
      );
      pending.current = { input, operation };
      if (typeof input === "string") {
        const revoked = await revokeGrant(id, input, operation);
        owner.check();
        setItems((prev) => prev.map((g) => (g.grant_id === input ? revoked : g)));
      } else {
        await createGrant(id, input, operation);
        owner.check();
        setEditing(false);
        await refresh(null, owner.signal);
      }
      pending.current = null;
    } catch (reason) {
      if (!owner.signal.aborted) {
        const info = presentApiError(reason);
        setError(
          info.kind === "api_error" ? info.message : "没有收到确认。可以重试这次操作，或重新打开核对授权。"
        );
      }
    } finally {
      saving.current = false;
      if (!owner.signal.aborted) setBusy(false);
    }
  };
  const dismiss = (): void => {
    if (!saving.current) close();
  };
  return (
    <dialog
      className={styles["dialog"]}
      aria-label="外部助手"
      ref={dialog}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
    >
      <header className={styles["header"]}>
        <div>
          <span>外部助手 · 仅限本书</span>
          <h2>{project.title}</h2>
          <small>建于 {when(project.created_at)}</small>
        </div>
        <button type="button" onClick={dismiss} aria-label="关闭" disabled={busy && editing}>
          关闭
        </button>
      </header>
      <div className={styles["body"]}>
        {menuFailed ? (
          <p role="alert">
            {reading
              ? "暂时读不到材料名称。仍可核对当时的版本与交回内容。"
              : "暂时无法核对材料，仍可只发问题。请重新打开再选择原稿。"}
          </p>
        ) : null}
        {reading ? (
          <Suggestions
            projectId={id}
            owner={owner}
            menu={menu}
            back={() => {
              setReading(false);
              requestAnimationFrame(() => {
                historyButton.current?.focus();
              });
            }}
          />
        ) : editing ? (
          <GrantEditor
            menu={menu}
            busy={busy}
            submit={(body) => {
              void save(body);
            }}
            cancel={() => {
              pending.current = null;
              if (items.length === 0) {
                dismiss();
                return;
              }
              setError("");
              setEditing(false);
            }}
          />
        ) : (
          <div className={styles["stack"]}>
            {items.length > 0 ? (
              <div className={styles["buttons"]}>
                <button
                  type="button"
                  ref={historyButton}
                  className={styles["primary"]}
                  disabled={busy}
                  onClick={() => {
                    setReading(true);
                  }}
                >
                  外部助手的建议
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEditing(true);
                    setError("");
                  }}
                >
                  新增授权
                </button>
              </div>
            ) : null}
            {items.map((grant) => {
              const target = menu?.targets.find((t) => t.id === grant.chapter_id);
              return (
                <article className={styles["grant"]} key={grant.grant_id}>
                  <h3>
                    {stateNames[grant.state]} · {when(grant.created_at)}
                  </h3>
                  <p>
                    {target?.label ?? (grant.chapter_id ? "已指定原章" : "不指定章节")} · {scopeText(grant)}
                  </p>
                  {grant.materials.length ? (
                    <ul>
                      {grant.materials.map((m) => (
                        <li key={materialKey(m)}>{materialLabel(m, menu?.choices ?? [], menu?.targets)}</li>
                      ))}
                    </ul>
                  ) : (
                    <p>未交出原文</p>
                  )}
                  <p>授权到期时间 · {when(grant.expires_at)}</p>
                  {grant.state === "active" ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        void save(grant.grant_id);
                      }}
                    >
                      收回授权
                    </button>
                  ) : null}
                </article>
              );
            })}
            {next ? (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  void refresh(next, owner.signal);
                }}
              >
                查看更多授权
              </button>
            ) : null}
            {items.length > 0 ? <p>收回后，助手无法继续读取或交回内容。已交出的内容无法远程收回。</p> : null}
          </div>
        )}
        {busy ? <p role="status">正在核对授权…</p> : null}
        {error ? (
          <p role="alert" className={styles["warning"]}>
            {error}
          </p>
        ) : null}
      </div>
    </dialog>
  );
}

function Launcher({ project }: ProjectProps): React.ReactElement {
  const [owner, setOwner] = React.useState<CliLifetime | null>(null);
  const [failed, setFailed] = React.useState(false);
  React.useLayoutEffect(() => {
    if (!owner) return;
    const dismiss = (): void => {
      setOwner(null);
    };
    owner.signal.addEventListener("abort", dismiss, { once: true });
    return () => {
      owner.signal.removeEventListener("abort", dismiss);
      owner.close();
    };
  }, [owner]);
  return (
    <>
      <button
        type="button"
        className={styles["open"]}
        aria-haspopup="dialog"
        onClick={() => {
          try {
            setOwner(beginCliLifetime());
            setFailed(false);
          } catch {
            setFailed(true);
          }
        }}
      >
        外部助手
      </button>
      {failed ? <span role="alert">请重新登录后再试。</span> : null}
      {owner ? (
        <ProjectDialog
          owner={owner}
          project={project}
          close={() => {
            owner.close();
          }}
        />
      ) : null}
    </>
  );
}
export function ExternalAssistant({ project }: ProjectProps): React.ReactNode {
  const { state } = useAuthSession();
  if (state.kind !== "authenticated") return null;
  return (
    <Launcher
      key={state.session.tenant.id + ":" + state.session.user.id + ":" + project.id}
      project={project}
    />
  );
}
