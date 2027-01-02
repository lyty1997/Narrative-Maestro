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
import { CliLauncher } from "./launcher.tsx";
import { grantOutcomeUnknown, useGrantRecheck, useGrantWrites, type GrantOwner } from "./grant-activity.ts";
import { createGrant, extendGrant, grantOverview, grantPage, revokeGrant } from "./api.ts";
import { GrantEditor } from "./grant-editor.tsx";
import { Suggestions } from "./suggestions.tsx";
import { announceGrantChange } from "./lifetime.ts";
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
  readonly owner: GrantOwner;
  readonly close: () => void;
}
function ProjectDialog({ project, owner, close }: DialogProps): React.ReactElement {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const [menu, setMenu] = React.useState<SelectionMenu | null>(null);
  const [menuFailed, setMenuFailed] = React.useState(false);
  const [items, setItems] = React.useState<CliBoundGrant[]>([]);
  const displayed = React.useRef<string | null>(null);
  const [next, setNext] = React.useState<string | null>(null);
  const [editing, setEditing] = React.useState(false);
  const [reading, setReading] = React.useState(false);
  const historyButton = React.useRef<HTMLButtonElement>(null);
  const [error, setError] = React.useState<string | { action: "create" }>("");
  const [busy, setBusy] = React.useState(true);
  const [extension, setExtension] = React.useState({ id: "", until: "" });
  const saving = React.useRef(false);
  const { pending, run, settle } = useGrantWrites(owner);
  const id = project.id;
  const { uncertain, retry } = useGrantRecheck(id, owner, items, busy, async (signal) => {
    owner.check();
    const page = await grantOverview(id, createQueryOperationContextOwner()(signal));
    signal.throwIfAborted();
    owner.check();
    // 原授权已退出或截止已变化时，旧操作不能再提交。列表无法替代首次授权的原号回执。
    settle(
      (intent) =>
        intent.action !== "cli.grant.create" &&
        (page.activeId !== intent.grantId ||
          (intent.action === "cli.grant.extend" && page.active?.expires_at !== intent.expected))
    );
    // 换发时重建首屏，不能把延长中的操作移交新授权。原授权仅延期时保留已展开的历史页。
    if (page.activeId !== displayed.current) {
      displayed.current = page.activeId;
      setItems(page.items);
      setNext(page.next);
      setExtension({ id: "", until: "" });
    } else if (page.active) {
      const active = page.active;
      if (items.some((row) => row.grant_id === active.grant_id && row.expires_at !== active.expires_at))
        setExtension({ id: "", until: "" });
      setItems((old) => old.map((row) => (row.grant_id === active.grant_id ? active : row)));
    }
  });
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
    if (busy || uncertain || saving.current || extension.id !== grant.grant_id) return;
    const next = Date.parse(extension.until);
    if (!(next > Date.parse(grant.expires_at))) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      const until = new Date(next).toISOString();
      await run(
        { action: "cli.grant.extend", grantId: grant.grant_id, expected: grant.expires_at, until },
        (operation) => extendGrant(grant, until, operation)
      );
      owner.check();
      setExtension({ id: "", until: "" });
    } catch (reason) {
      if (!owner.signal.aborted) {
        const info = presentApiError(reason);
        if (!grantOutcomeUnknown(info)) setError(info.message);
      }
    } finally {
      saving.current = false;
      if (!owner.signal.aborted) {
        announceGrantChange(id, null);
        setBusy(false);
      }
    }
  };
  const save = async (
    input: CliGrantRequest | string,
    recheck?: (message: string) => void,
    shared = false
  ): Promise<void> => {
    if (saving.current || busy || uncertain) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      if (typeof input === "string") {
        const revoked = await run({ action: "cli.grant.revoke", grantId: input }, (operation) =>
          revokeGrant(id, input, operation)
        );
        owner.check();
        if (displayed.current === input) displayed.current = null;
        setItems((prev) => prev.map((g) => (g.grant_id === input ? { ...g, ...revoked } : g)));
      } else {
        await run({ action: "cli.grant.create", input, shared }, (operation) =>
          createGrant(id, input, operation, shared)
        );
        owner.check();
        setEditing(false);
        await refresh(null, owner.signal);
      }
      if (!owner.signal.aborted) announceGrantChange(id, typeof input === "string" ? input : null);
    } catch (reason) {
      if (!owner.signal.aborted) {
        const info = presentApiError(reason);
        if (info.kind === "api_error" && info.errorCode === "cli.handoff_changed" && recheck) {
          // 旧确认不再有效。保留本次选材，重读双方供本人再确认，不重发授权。
          announceGrantChange(id, null);
          recheck(info.message);
          await refresh(null, owner.signal, true);
        } else if (grantOutcomeUnknown(info)) {
          // 仅触发当前授权回读。保留原确认页、原预期值和幂等键，由本人决定是否重试。
          if (typeof input !== "string") setError({ action: "create" });
          announceGrantChange(id, null);
        } else {
          setError(info.message);
          if (typeof input === "string") announceGrantChange(id, null);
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
  const active = items.find((row) => row.state === "active");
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
            busy={busy || uncertain}
            submit={(body, recheck, shared) => {
              void save(body, recheck, shared);
            }}
            cancel={() => {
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
            {!uncertain && items.some((row) => row.state === "active") ? (
              <p>授权按显示的截止时间结束。关闭网页不会停止本次创作。</p>
            ) : null}
            {items.map((grant) => {
              const waiting = uncertain && grant.state === "active";
              const target = menu?.targets.find((t) => t.id === grant.chapter_id);
              return (
                <article className={styles["grant"]} key={grant.grant_id}>
                  <h3>
                    {waiting ? "授权待核实" : stateNames[grant.state]} · {when(grant.created_at)}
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
                  {grant.state === "active" && !waiting ? (
                    <p>
                      {grant.period_kind ? "本次创作" : "旧版授权"}截止于 {when(grant.expires_at)}
                    </p>
                  ) : null}
                  {grant.state === "active" &&
                  pending.some(
                    (intent) => intent.action === "cli.grant.extend" && intent.grantId === grant.grant_id
                  ) ? (
                    <p role="alert" className={styles["warning"]}>
                      未确认延期结果，请核对写作机上的最新截止时间。
                    </p>
                  ) : null}
                  {grant.state === "active" &&
                  pending.some(
                    (intent) => intent.action === "cli.grant.revoke" && intent.grantId === grant.grant_id
                  ) ? (
                    <p role="alert" className={styles["warning"]}>
                      还不能确定是否已收回授权，请先核对当前状态。
                    </p>
                  ) : null}
                  {grant.state === "active" && grant.period_kind === "creation" ? (
                    extension.id === grant.grant_id ? (
                      <fieldset disabled={busy || waiting}>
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
                        disabled={busy || waiting}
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
                      disabled={busy || waiting}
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
        {!reading && uncertain && retry ? (
          <p role="status">
            暂时无法确认分享期限。{" "}
            <button type="button" disabled={busy} onClick={retry}>
              重新核对
            </button>
          </p>
        ) : null}
        {error ? (
          <p role="alert" className={styles["warning"]}>
            {typeof error === "string" ? (
              error
            ) : (
              <>
                还不能确定授权是否已更新。
                {uncertain
                  ? "请先核对写作机上的当前授权。"
                  : (active ? "当前授权给" + pairName(active.binding) + "。" : "当前没有有效授权。") +
                    "再次确认原内容时会按原申请核对结果。"}
              </>
            )}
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
