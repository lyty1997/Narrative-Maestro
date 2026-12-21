"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：分步核对本次协作的问题、原件版本与允许的交回内容，确认前不发送。
 */

import * as React from "react";
import {
  CliGrantRequestSchema,
  type CliGrantRequest,
  type CliKind,
  type CliMaterial
} from "@narrative-maestro/shared";
import {
  materialKey,
  materialLabel,
  versionLabel,
  scopeText,
  verbs,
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
  readonly busy: boolean;
  readonly submit: (body: CliGrantRequest, recheck: (message: string) => void) => void;
  readonly cancel: () => void;
}
const kinds: readonly CliKind[] = ["discussion", "draft", "review_note"];

export function GrantEditor({
  projectId,
  owner,
  canChat,
  menu,
  busy,
  submit,
  cancel
}: EditorProps): React.ReactElement {
  const pair = usePairReview<CliGrantRequest>(owner, projectId);
  const { code, preview, previous, assistant } = pair;
  const [question, setQuestion] = React.useState("");
  const [history, setHistory] = React.useState<SharedPair[]>([]);
  const [chat, setChat] = React.useState(false);
  const [chapter, setChapter] = React.useState("");
  const [selected, setSelected] = React.useState<CliMaterial[]>([]);
  const [actions, setActions] = React.useState<CliKind[]>([]);
  const reviewable = selected.some((m) => m.id === chapter && (m.kind === "draft" || m.kind === "chapter"));
  const permitted = (kind: CliKind): boolean =>
    kind === "discussion" || (kind === "draft" ? !!chapter : reviewable);
  const allow = actions.filter(permitted);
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
      <div className={styles["stack"]}>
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
            <p>新助手只能看到本次选中的材料和问答。未回答的问题需要重新发起。</p>
          </div>
        ) : null}
        <p>
          配对码 {preview.pair_code.slice(0, 5)}…{preview.pair_code.slice(-5)} · {target}
        </p>
        <div className={styles["excerpt"]}>{preview.question}</div>
        {preview.materials.length === 0 ? (
          <p>{history.length ? "没有另选原稿。" : "只交出问题，不交出原稿。"}</p>
        ) : (
          <>
            <ul>
              {preview.materials.map((m) => (
                <li key={materialKey(m)}>{materialLabel(m, menu?.choices ?? [])}</li>
              ))}
            </ul>
            <p className={styles["warning"]}>
              只交出上面列出的已保存版本。若还有未保存的修改，请先取消，保存后重新核对。
            </p>
          </>
        )}
        <SharedHistory selected={history} />
        {preview.director_chat ? (
          <p>
            允许外部助手接着聊。你主动发问后，本次问答会写入这本书的 Director 对话。上面的问题不会自动发送。
          </p>
        ) : null}
        <p>
          {preview.allow.length
            ? "允许交回 · " + scopeText(preview)
            : preview.director_chat
              ? "不允许另交候选稿或建议。"
              : "仅供阅读，不能交回内容。"}
        </p>
        <p>你在这本书里写作或操作时，分享会继续。连续 1 小时没有操作，系统会停止分享。</p>
        <p>退出当前账号后提前失效。收回授权后，已经交出的内容无法远程收回。</p>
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
            disabled={busy}
            onClick={() => {
              submit(preview, pair.recheck);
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
          rows={3}
          placeholder="例如，前面的哪处伏笔还没有回应？"
          value={question}
          onChange={(e) => {
            setQuestion(e.target.value);
          }}
        />
      </label>
      {count > 4000 ? <p role="alert">问题最多 4,000 字，请缩短后再试。</p> : null}
      <label>
        目标章节
        <select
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
      <details className={styles["picker"]}>
        <summary>允许阅读的材料 · 已选 {selected.length} / 16</summary>
        <p>只交出明确选中的版本。选择目标章不会自动交出正文。</p>
        {menu === null ? (
          <p>正在读取可选材料…</p>
        ) : menu.choices.length === 0 ? (
          <p>还没有保存过材料，可以只发问题。</p>
        ) : null}
        <div className={styles["choices"]}>
          {menu?.choices.map(({ ref, label }) => {
            const checked = selected.some((item) => materialKey(item) === materialKey(ref));
            return (
              <label key={materialKey(ref)}>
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
            );
          })}
        </div>
        {selected.length >= 16 ? <p role="status">已选满 16 项，取消一项后可换选。</p> : null}
      </details>
      <HistoryPicker projectId={projectId} owner={owner} selected={history} change={setHistory} />
      {canChat ? (
        <fieldset>
          <legend>Director 对话</legend>
          <label>
            <input
              type="checkbox"
              checked={chat}
              onChange={(e) => {
                setChat(e.target.checked);
              }}
            />
            让外部助手接着聊
          </label>
          <p>
            除上面选中的旧对话外，只共享这次授权内的问答。你主动发问后，助手才能接话。不会自动发送问题或调用站内模型。
          </p>
        </fieldset>
      ) : null}
      <fieldset>
        <legend>允许交回的内容</legend>
        {kinds.map((kind) => (
          <label key={kind}>
            <input
              type="checkbox"
              disabled={!permitted(kind)}
              checked={allow.includes(kind)}
              onChange={(e) => {
                setActions(e.target.checked ? [...allow, kind] : allow.filter((k) => k !== kind));
              }}
            />
            {verbs[kind]}
          </label>
        ))}
        <p>这些选项与对话分开。起草需要目标章，审阅还需勾选该章的原文。</p>
      </fieldset>
      <div className={styles["buttons"]}>
        <button type="button" onClick={cancel}>
          取消
        </button>
        <button
          type="button"
          className={styles["primary"]}
          disabled={!parsed.success || busy}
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
