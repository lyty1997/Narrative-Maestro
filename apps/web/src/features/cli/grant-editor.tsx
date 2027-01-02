"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：分步核对本次协作的问题、原件版本与允许的交回内容，确认前不发送。
 */

import * as React from "react";
import { perspective } from "../rules/plan-text.ts";
import {
  CliGrantRequestSchema,
  type CliGrantRequest,
  type CliKind,
  type CliMaterial
} from "@narrative-maestro/shared";
import {
  materialKey,
  savedChoice,
  versionLabel,
  scopeText,
  verbs,
  type MaterialChoice,
  type SelectionMenu
} from "./materials.ts";
import { HistoryPicker, SharedHistory, type SharedPair } from "./history-picker.tsx";
import type { CliLifetime } from "./lifetime.ts";
import { assistantName, pairName, usePairReview } from "./pair-preview.tsx";
import styles from "./assistant.module.css";

interface EditorProps {
  readonly projectId: string;
  readonly owner: CliLifetime;
  readonly canChat: boolean;
  readonly menu: SelectionMenu | null;
  readonly menuFailed?: boolean;
  readonly busy: boolean;
  readonly submit: (body: CliGrantRequest, recheck: (message: string) => void, shared: boolean) => void;
  readonly cancel: () => void;
}
const kinds: readonly CliKind[] = ["discussion", "draft", "review_note"];

function isChapterText(m: CliMaterial, chapter: string): boolean {
  return m.id === chapter && (m.kind === "draft" || m.kind === "chapter");
}

function reviewHint(chapter: string, menu: SelectionMenu): string {
  if (!menu.targets.length) return "请先创建章节并保存工作稿。";
  if (!chapter) return "先选目标章节，再勾选本章工作稿或正式版。";
  return menu.choices.some(({ ref }) => isChapterText(ref, chapter))
    ? "请在「允许阅读的材料」里勾选本章的工作稿或正式版。"
    : "这章还没有可选的正文。请先保存工作稿，再重新打开「外部助手」。";
}

function PlanPreview({ plan }: Pick<MaterialChoice, "plan">): React.ReactNode {
  if (!plan) return null;
  const fields = [
    ["梗概", plan.text],
    ["写作要求", plan.author_note],
    ["叙述视角", perspective(plan.perspective)],
    ["叙事视点", perspective(plan.pov)],
    ["语气", plan.tone],
    ["结尾", plan.ending],
    ["结尾悬念", plan.ending_hook]
  ] as const;
  return (
    <details className={styles["plan"]}>
      <summary>预览本章安排</summary>
      <div className={styles["excerpt"]}>
        {fields.map(([name, value]) =>
          value === undefined ? null : (
            <div key={name}>
              <strong>{name}</strong>
              <div>{value === "" ? "（空）" : value}</div>
            </div>
          )
        )}
      </div>
    </details>
  );
}

export function GrantEditor({
  projectId,
  owner,
  canChat,
  menu,
  menuFailed = false,
  busy,
  submit,
  cancel
}: EditorProps): React.ReactElement {
  const pair = usePairReview<CliGrantRequest>(owner, projectId);
  const [hours, setHours] = React.useState<2 | 8 | 24 | 0>(8);
  const [until, setUntil] = React.useState("");
  const deadline = hours ? Date.now() + hours * 3600000 : Date.parse(until);
  // 浏览器墙钟可能与写作机不同，是否仍在未来由写作机裁决。
  const validPeriod = Number.isFinite(deadline);
  const { code, preview, previous, assistant } = pair;
  const [question, setQuestion] = React.useState("");
  const [history, setHistory] = React.useState<SharedPair[]>([]);
  const [chat, setChat] = React.useState(false);
  const [chapter, setChapter] = React.useState("");
  const [selected, setSelected] = React.useState<CliMaterial[]>([]);
  const [actions, setActions] = React.useState<CliKind[]>([]);
  const chapterHint = React.useId();
  const actionHint = React.useId();
  const chatHint = React.useId();
  const permitted: Record<CliKind, boolean> = {
    discussion: true,
    draft: !!chapter,
    review_note: selected.some((m) => isChapterText(m, chapter))
  };
  const hints: Partial<Record<CliKind, string>> = menu
    ? {
        draft: menu.targets.length ? "请先在「目标章节」里选一章。" : "先创建一章，再重新打开「外部助手」。",
        review_note: reviewHint(chapter, menu)
      }
    : {};
  const allow = actions.filter((kind) => permitted[kind]);
  const parsed = CliGrantRequestSchema.safeParse({
    pair_code: code,
    ...(history.length && { history_message_ids: history.flatMap((p) => [p.questionId, p.answerId]) }),
    ...(canChat && chat && { director_chat: true }),
    question,
    materials: selected,
    allow,
    ...(chapter ? { chapter_id: chapter } : {})
  });
  const target = menu?.targets.find((t) => t.id === chapter)?.label ?? "不指定章节";
  const ready = selected.every((item) => savedChoice(item, menu?.choices ?? []));
  const count = Array.from(question).length;
  const update = (ref: CliMaterial, checked: boolean): void => {
    if (checked && selected.length >= 16) return;
    const next = checked
      ? [...selected, ref]
      : selected.filter((item) => materialKey(item) !== materialKey(ref));
    setSelected(next);
    if (!checked && ref.id === chapter) setActions(allow.filter((k) => k !== "review_note"));
  };
  if (pair.waiting) return pair.waiting;
  if (preview)
    return (
      <div className={`${styles["stack"]} ${styles["review"]}`}>
        <h3 ref={pair.title} tabIndex={-1}>
          请核对本次授权
        </h3>
        {pair.notice}
        {previous ? (
          <div className={styles["warning"]}>
            <strong>当前授权给{pairName(previous.binding)}</strong>
            <p>
              {assistantName(previous.binding) === assistant
                ? "确认后，上一次授权的 " + assistant
                : "交给 " + assistant + " 后，" + assistantName(previous.binding)}{" "}
              将无法继续读取或交稿。之前收到的内容会保留。
            </p>
            <p>
              {pair.shared
                ? "确认后旧授权失效。此设备上的所有助手只能通过新授权使用本次选中的材料和问答。"
                : "新助手只能看到本次选中的材料和问答。"}
              未回答的问题需要重新发起。
            </p>
          </div>
        ) : null}
        <p className={styles["reviewMeta"]}>
          作品分享码 {preview.pair_code.slice(0, 5)}…{preview.pair_code.slice(-5)} · {target}
        </p>
        <div>
          <h4>你给助手的任务</h4>
          <div className={styles["excerpt"]}>{preview.question}</div>
        </div>
        {preview.materials.length === 0 ? (
          <p>
            {history.length ? "未附上书稿。下面的对话如果引用了原文，助手也能看到。" : "未分享书稿或旧对话。"}
          </p>
        ) : (
          <div>
            <h4>分享的材料</h4>
            <p className={styles["muted"]}>助手能阅读以下版本，之后的修改不会自动分享。</p>
            <ul>
              {preview.materials.map((m) => {
                const item = savedChoice(m, menu?.choices ?? []);
                return (
                  <li key={materialKey(m)}>
                    {item ? versionLabel(m, item.label) : "材料已有变化，请返回重新选择。"}
                    {item && <PlanPreview {...item} />}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        <SharedHistory selected={history} />
        {preview.director_chat ? (
          <p>新问答会保存在本书的 Director 对话里。填写任务不会自动发送消息。</p>
        ) : null}
        <p className={styles["permission"]}>
          {preview.allow.length
            ? "助手可以提交" + scopeText(preview) + "，不会直接改动你的原稿。"
            : preview.director_chat
              ? "助手可以回复消息，不能另外交稿。"
              : "仅供阅读。助手不能在书中回复或交稿。"}
        </p>
        {pair.shared ? (
          <fieldset className={styles["period"]} disabled={busy}>
            <legend>本次创作时长</legend>
            <div className={styles["periodOptions"]}>
              {([2, 8, 24, 0] as const).map((h) => (
                <label key={h} className={styles["periodChoice"]}>
                  <input
                    type="radio"
                    name="period"
                    checked={hours === h}
                    onChange={() => {
                      setHours(h);
                    }}
                  />
                  <span>{h ? `${h} 小时` : "自定义截止"}</span>
                </label>
              ))}
            </div>
            {!hours && (
              <input
                aria-label="截止时间"
                type="datetime-local"
                value={until}
                onChange={(e) => {
                  setUntil(e.target.value);
                }}
              />
            )}
            <div className={styles["deadline"]} role="status">
              {validPeriod ? (
                <>
                  <span>预计截止</span>
                  <time dateTime={new Date(deadline).toISOString()}>
                    {new Date(deadline).toLocaleString("zh-CN", {
                      month: "long",
                      day: "numeric",
                      year: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                      hourCycle: "h23"
                    })}
                  </time>
                  <span className={styles["zone"]}>
                    本地时间 · {Intl.DateTimeFormat().resolvedOptions().timeZone}
                  </span>
                </>
              ) : (
                "请选择未来的截止时间。"
              )}
            </div>
            <p>以写作机确认的截止时间为准。关闭网页后仍可协作，助手调用不会延长授权。</p>
          </fieldset>
        ) : (
          <p>旧版授权按原登录期限限制，最长一小时。</p>
        )}
        <p className={styles["muted"]}>主动退出当前账号会提前结束授权。已经分享的内容无法远程收回。</p>
        <div className={styles["buttons"]}>
          <button type="button" onClick={cancel} disabled={busy}>
            取消
          </button>
          <button
            type="button"
            onClick={() => {
              pair.reset();
            }}
            disabled={busy}
          >
            返回修改
          </button>
          <button
            type="button"
            className={styles["primary"]}
            disabled={busy || !ready || (pair.shared && !validPeriod)}
            onClick={() => {
              if (!ready) return;
              if (!pair.shared) {
                submit(preview, pair.recheck, false);
                return;
              }
              if (!validPeriod) return;
              const period = hours ? { hours } : { until: new Date(deadline).toISOString() };
              submit({ ...preview, period }, pair.recheck, true);
            }}
          >
            {previous ? "交给 " + assistant : "确认授权"}
          </button>
        </div>
      </div>
    );
  return (
    <div className={styles["stack"]}>
      {pair.field}
      <label>
        想请助手做什么
        <textarea
          required
          rows={3}
          placeholder="例如，帮我给这一章另写一个结尾。"
          value={question}
          onChange={(e) => {
            setQuestion(e.target.value);
          }}
        />
      </label>
      {count > 4000 ? <p role="alert">任务说明最多 4,000 字，请缩短后再试。</p> : null}
      <div>
        <label>
          目标章节
          <select
            disabled={!menu?.targets.length}
            aria-describedby={chapterHint}
            value={chapter}
            onChange={(e) => {
              setChapter(e.target.value);
              setActions(allow.filter((kind) => kind === "discussion"));
            }}
          >
            <option value="">不指定章节</option>
            {menu?.targets.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
        <p className={styles["hint"]} id={chapterHint}>
          {!menu
            ? menuFailed
              ? "暂时无法选择章节。"
              : "正在加载章节…"
            : menu.targets.length === 0
              ? "这本书还没有章节，可以先请助手给些讨论建议。"
              : "在下方勾选工作稿或正式版，助手才能读到正文。"}
        </p>
      </div>
      <details className={styles["picker"]}>
        <summary>允许阅读的材料 · 已选 {selected.length} / 16</summary>
        {menu === null ? (
          <p>{menuFailed ? "请重新打开「外部助手」再选材料。" : "正在加载可选材料…"}</p>
        ) : menu.choices.length === 0 ? (
          <p>还没有可选的材料。保存大纲、章节安排或正文后，再打开「外部助手」就能选择。</p>
        ) : (
          <p>勾选要分享的版本。未保存的修改不会包含在内。</p>
        )}
        <div className={styles["choices"]}>
          {menu?.choices.map((item) => {
            const { ref, label } = item;
            const checked = selected.some((old) => materialKey(old) === materialKey(ref));
            return (
              <div key={materialKey(ref)}>
                <label>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!checked && selected.length >= 16}
                    onChange={(e) => {
                      update(ref, e.target.checked);
                    }}
                  />
                  {versionLabel(ref, label)}
                </label>
                <PlanPreview {...item} />
              </div>
            );
          })}
        </div>
        {selected.length >= 16 ? <p role="status">已选满 16 项，取消一项后可换选。</p> : null}
      </details>
      {!ready && <p role="alert">材料已变化，请重新打开「外部助手」再选一次。</p>}
      <fieldset className={styles["actions"]}>
        <legend>允许助手提交的内容（可多选）</legend>
        {kinds.map((kind) => {
          const hint = !permitted[kind] && hints[kind];
          return (
            <div key={kind}>
              <label>
                <input
                  type="checkbox"
                  disabled={!permitted[kind]}
                  aria-describedby={hint ? actionHint + kind : undefined}
                  checked={allow.includes(kind)}
                  onChange={(e) => {
                    setActions(e.target.checked ? [...allow, kind] : allow.filter((k) => k !== kind));
                  }}
                />
                {verbs[kind]}
              </label>
              {hint && <p id={actionHint + kind}>{hint}</p>}
            </div>
          );
        })}
        <p>助手提交后，可在「外部助手的建议」里查看。原稿会保留。</p>
      </fieldset>
      <HistoryPicker projectId={projectId} owner={owner} selected={history} change={setHistory} />
      {canChat ? (
        <fieldset>
          <legend>在 Director 里继续提问</legend>
          <label>
            <input
              type="checkbox"
              checked={chat}
              aria-describedby={chatHint}
              onChange={(e) => {
                setChat(e.target.checked);
              }}
            />
            让外部助手接着聊
          </label>
          <p id={chatHint}>
            勾选后，可在「提问对象」里选这位助手继续聊。你与站内 Director 的新对话不会分享给它。
          </p>
        </fieldset>
      ) : null}
      <div className={styles["buttons"]}>
        <button type="button" onClick={cancel}>
          取消
        </button>
        <button
          type="button"
          className={styles["primary"]}
          disabled={!parsed.success || busy || !ready}
          onClick={() => {
            if (parsed.success) void pair.check(parsed.data);
          }}
        >
          核对授权
        </button>
      </div>
    </div>
  );
}
