"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在当前书内管理本机助手的配对、核对、重开回读和逐项撤回。
 */

import * as React from "react";
import type { CliBoundGrant, CliGrantRequest, ProjectResource } from "@narrative-maestro/shared";
import { presentApiError } from "../../api/errors.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { CliLauncher, useGrantClocks } from "./launcher.tsx";
import { createGrant, extendGrant, grantOverview, grantPage, revokeGrant, type CliMutation } from "./api.ts";
import { GrantEditor } from "./grant-editor.tsx";
import { Suggestions } from "./suggestions.tsx";
import { announceGrantChange, cliMutation, type CliLifetime } from "./lifetime.ts";
import { loadMenu, materialKey, materialLabel, scopeText, type SelectionMenu } from "./materials.ts";
import { pairName } from "./pair-preview.tsx";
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
const stateNames = {
  active: "已授权",
  revoked: "已收回",
  expired: "已自动收回",
  session_ended: "登录已结束"
};
interface ProjectProps {
  readonly project: Readonly<ProjectResource>;
}
interface DialogProps extends ProjectProps {
  readonly owner: CliLifetime;
  readonly close: () => void;
}
function ProjectDialog({ project, owner, close }: DialogProps): React.ReactElement {
  const clocks = useGrantClocks();
  const dialog = React.useRef<HTMLDialogElement>(null);
  const [menu, setMenu] = React.useState<SelectionMenu | null>(null);
  const [menuFailed, setMenuFailed] = React.useState(false);
  const [items, setItems] = React.useState<CliBoundGrant[]>([]);
  const displayed = React.useRef<string | null>(null);
  const [next, setNext] = React.useState<string | null>(null);
  const [editing, setEditing] = React.useState(false);
  const [reading, setReading] = React.useState(false);
  const historyButton = React.useRef<HTMLButtonElement>(null);
  const [error, setError] = React.useState("");
  const [busy, setBusy] = React.useState(true);
  const [extension, setExtension] = React.useState({ id: "", until: "" });
  const saving = React.useRef(false);
  const pending = React.useRef<{ input: string | CliGrantRequest; operation: CliMutation } | null>(null);
  const extending = React.useRef<{ intent: string; operation: CliMutation } | null>(null);
  const id = project.id;
  const refresh = React.useCallback(
    async (cursor: string | null, signal: AbortSignal, keepEditing = false): Promise<void> => {
      try {
        owner.check();
        const context = createQueryOperationContextOwner()(
          AbortSignal.any([signal, AbortSignal.timeout(15000)])
        );
        const more = cursor === null ? null : await grantPage(id, cursor, context);
        // 翻页期间其他登录可能已经换人。此时从新首屏开始，不能把两次授权都显示成有效。
        const append = more !== null && more.activeId === displayed.current;
        const page = append ? more : await grantOverview(id, context);
        signal.throwIfAborted();
        owner.check();
        displayed.current = page.activeId;
        setItems((old) =>
          !append
            ? page.items
            : [...old, ...page.items.filter((g) => !old.some((a) => a.grant_id === g.grant_id))]
        );
        setNext(page.next);
        if (cursor === null && !keepEditing) setEditing(page.items.length === 0);
      } catch (reason) {
        if (!signal.aborted) setError(presentApiError(reason).message + " 请重新打开「外部助手」查看授权。");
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
  const extend = async (grant: CliBoundGrant) => {
    if (busy || saving.current || extension.id !== grant.grant_id) return;
    const next = Date.parse(extension.until);
    if (!(next > Date.parse(grant.expires_at))) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      const intent = JSON.stringify([grant.grant_id, grant.expires_at, next]);
      const operation = cliMutation(
        owner,
        "cli.grant.extend",
        extending.current?.intent === intent ? extending.current.operation : undefined
      );
      extending.current = { intent, operation };
      await extendGrant(grant, new Date(next).toISOString(), operation);
      owner.check();
      extending.current = null;
      setExtension({ id: "", until: "" });
      await refresh(null, owner.signal);
    } catch {
      if (!owner.signal.aborted) {
        setError("未确认延期结果，请核对写作机上的最新截止时间。");
        await refresh(null, owner.signal);
      }
    } finally {
      saving.current = false;
      if (!owner.signal.aborted) setBusy(false);
    }
  };
  const save = async (
    input: CliGrantRequest | string,
    recheck?: (message: string) => void,
    shared = false
  ): Promise<void> => {
    if (saving.current || busy) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      // 确认页会重新组合周期对象，逐字段相同的快照重试时保留原幂等键。
      const operation = cliMutation(
        owner,
        typeof input === "string" ? "cli.grant.revoke" : "cli.grant.create",
        pending.current && JSON.stringify(pending.current.input) === JSON.stringify(input)
          ? pending.current.operation
          : undefined
      );
      pending.current = { input, operation };
      if (typeof input === "string") {
        const revoked = await revokeGrant(id, input, operation);
        owner.check();
        if (displayed.current === input) displayed.current = null;
        setItems((prev) => prev.map((g) => (g.grant_id === input ? { ...g, ...revoked } : g)));
      } else {
        await createGrant(id, input, operation, shared);
        owner.check();
        setEditing(false);
        await refresh(null, owner.signal);
      }
      pending.current = null;
      if (!owner.signal.aborted) announceGrantChange(id, typeof input === "string" ? input : null);
    } catch (reason) {
      if (!owner.signal.aborted) {
        const info = presentApiError(reason);
        if (info.kind === "api_error" && info.errorCode === "cli.handoff_changed" && recheck) {
          // 旧确认不再有效。保留本次选材，重读双方供本人再确认，不重发授权。
          pending.current = null;
          announceGrantChange(id, null);
          recheck(info.message);
          await refresh(null, owner.signal, true);
        } else {
          setError(
            info.kind === "api_error"
              ? info.message
              : "还不能确定授权是否已更新。请重试，或重新打开「外部助手」查看。"
          );
        }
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
              ? "暂时无法显示材料名称。你仍能查看版本号和助手的建议。"
              : "材料列表加载失败。你仍可以请助手提供讨论建议。要分享书稿，请重新打开「外部助手」。"}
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
            projectId={id}
            owner={owner}
            canChat={project.status === "INSPIRATION" || project.status === "OUTLINE"}
            menu={menu}
            menuFailed={menuFailed}
            busy={busy}
            submit={(body, recheck, shared) => {
              void save(body, recheck, shared);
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
            {items.some((row) => clocks.current(row).state === "active") ? (
              <p>授权按显示的截止时间结束。关闭网页不会停止本次创作。</p>
            ) : null}
            {clocks.uncertain ? <p role="status">暂时无法确认分享期限，请重新打开核对。</p> : null}
            {items.map((item) => {
              const grant = clocks.current(item);
              const target = menu?.targets.find((t) => t.id === grant.chapter_id);
              return (
                <article className={styles["grant"]} key={grant.grant_id}>
                  <h3>
                    {stateNames[grant.state]} · {when(grant.created_at)}
                    {grant.director_chat &&
                    items.some(
                      (g) =>
                        g.director_chat &&
                        g.grant_id !== grant.grant_id &&
                        g.created_at.slice(0, 19) === grant.created_at.slice(0, 19)
                    )
                      ? " · " + grant.grant_id.slice(-6)
                      : ""}
                  </h3>
                  <p>{pairName(grant.binding)}</p>
                  <p>
                    {target?.label ?? (grant.chapter_id ? "已选章节" : "不指定章节")} ·{" "}
                    {grant.director_chat
                      ? "Director 对话" + (grant.allow.length ? "、" + scopeText(grant) : "")
                      : scopeText(grant)}
                  </p>
                  {grant.history_message_ids?.length ? (
                    <p>已共享 {grant.history_message_ids.length / 2} 组旧对话</p>
                  ) : null}
                  {grant.materials.length ? (
                    <ul>
                      {grant.materials.map((m) => (
                        <li key={materialKey(m)}>{materialLabel(m, menu?.choices ?? [], menu?.targets)}</li>
                      ))}
                    </ul>
                  ) : (
                    <p>没有附上书稿</p>
                  )}
                  {grant.state === "active" ? (
                    <p>
                      {grant.period_kind ? "本次创作" : "旧版授权"}截止于 {when(grant.expires_at)}
                    </p>
                  ) : null}
                  {grant.state === "active" && grant.period_kind === "creation" ? (
                    extension.id === grant.grant_id ? (
                      <fieldset disabled={busy}>
                        <legend>延长至（本地时间）</legend>
                        <input
                          type="datetime-local"
                          aria-label="新截止时间"
                          value={extension.until}
                          onChange={(e) => {
                            setExtension({ id: grant.grant_id, until: e.target.value });
                          }}
                        />
                        <button
                          type="button"
                          disabled={!(Date.parse(extension.until) > Date.parse(grant.expires_at))}
                          onClick={() => void extend(grant)}
                        >
                          确认延长
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setExtension({ id: "", until: "" });
                          }}
                        >
                          取消
                        </button>
                      </fieldset>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          setExtension({ id: grant.grant_id, until: "" });
                        }}
                      >
                        延长
                      </button>
                    )
                  ) : null}
                  {grant.state === "active" ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        void save(grant.grant_id);
                      }}
                    >
                      {grant.period_kind ? "结束本次创作" : "收回授权"}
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
            {items.length > 0 ? <p>收回授权会停止后续读稿和交稿，已分享的内容无法收回。</p> : null}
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

export function ExternalAssistant({ project }: ProjectProps): React.ReactNode {
  return (
    <CliLauncher label="外部助手" scope={project.id}>
      {(owner) => <ProjectDialog owner={owner} project={project} close={owner.close} />}
    </CliLauncher>
  );
}
