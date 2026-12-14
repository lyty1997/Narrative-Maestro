/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在章节工作台按明确 SHA 浏览历史版本，独立选择差异方向和已读取的目标。
 */

"use client";

import * as React from "react";
import { AppState } from "../../ui/app-state.tsx";
import { SessionDate } from "../auth/session-date.tsx";
import type { ChapterDetailSlotProps } from "../chapters/chapter-detail.tsx";
import { type HistoryItem } from "./api.ts";
import { ReadFailure, VersionDiff, VersionText, Waiting, type VersionAction } from "./version-evidence.tsx";
import { useVersions } from "./use-versions.ts";
import styles from "./versions.module.css";

export interface VersionSelection {
  readonly key: string;
  readonly from: string | null;
  readonly to: string;
}
type Props = ChapterDetailSlotProps & {
  readonly action?: VersionAction | undefined;
  readonly selection?: VersionSelection | undefined;
};
const sources = { author: "作者发布", writer: "生成", revert: "回退" } satisfies Record<
  HistoryItem["source"],
  string
>;

function ComparePicker({
  versions,
  chapterId,
  selection
}: Readonly<{
  versions: readonly HistoryItem[];
  chapterId: string;
  selection: VersionSelection | undefined;
}>): React.ReactElement {
  const changed = selection?.from && selection.from !== selection.to ? selection : null;
  const [base, setBase] = React.useState(changed?.from ?? "");
  const [head, setHead] = React.useState(changed?.to ?? "");
  const [compare, setCompare] = React.useState(!!changed);
  // 历史可能已翻页，仍可按两次详情证实的 SHA 读取差异，不假造版本列表行。
  const choices = versions.map((item) => ({ sha: item.sha, label: item.message || sources[item.source] }));
  const has = (sha: string): boolean => choices.some((version) => version.sha === sha);
  if (changed?.from && !has(changed.from)) choices.push({ sha: changed.from, label: "回退前" });
  if (changed && !has(changed.to)) choices.push({ sha: changed.to, label: "重新核对时" });
  const from = has(base) ? base : "";
  const to = has(head) ? head : "";
  const valid = !!from && !!to && from !== to;
  function picker(label: string, value: string, select: (sha: string) => void): React.ReactElement {
    return (
      <label>
        {label}
        <select
          value={value}
          onChange={(event) => {
            setCompare(false);
            select(event.currentTarget.value);
          }}
        >
          <option value="">请选择版本</option>
          {choices.map((item) => (
            <option key={item.sha} value={item.sha}>
              {item.label} · {item.sha}
            </option>
          ))}
        </select>
      </label>
    );
  }
  return (
    <>
      <div className={styles["picker"]}>
        {picker("起点版本", from, setBase)}
        {picker("终点版本", to, setHead)}
        <button
          type="button"
          disabled={!valid}
          onClick={() => {
            setBase(to);
            setHead(from);
          }}
        >
          交换方向
        </button>
        <button
          type="button"
          disabled={!valid}
          onClick={() => {
            setCompare(true);
          }}
        >
          查看差异
        </button>
      </div>
      {!compare && (from || to) ? (
        <p className={styles["direction"]} aria-label="已选择的版本方向">
          <code>
            {from || "未选起点"} → {to || "未选终点"}
          </code>
        </p>
      ) : null}
      {from && to && from === to ? <p role="status">请选择两个不同的版本。</p> : null}
      {compare && valid ? (
        <VersionDiff key={`${from}:${to}`} input={{ chapter_id: chapterId, base: from, head: to }} />
      ) : null}
    </>
  );
}

function History({ chapter, interactive, action, selection }: Props): React.ReactElement {
  const chapterId = chapter.id.toLowerCase();
  const query = useVersions(chapterId);
  const [picked, setPicked] = React.useState<string | null>(selection?.to ?? null);
  const { versions } = query;
  const selected = versions.find((item) => item.sha === picked);
  const selectedSha = selected?.sha ?? (picked === selection?.to ? picked : null);
  if (query.isPending) return <Waiting name="版本列表" />;
  if (query.isError && !versions.length)
    return <ReadFailure name="版本列表" error={query.error} retry={query.refetch} />;
  const refresh = (
    <button
      type="button"
      disabled={query.isFetching}
      onClick={() => {
        void query.refetch().catch(() => undefined);
      }}
    >
      {query.isRefetching ? "正在刷新…" : "刷新版本"}
    </button>
  );
  if (!versions.length)
    return (
      <>
        <AppState
          model={{
            kind: "empty",
            title: "暂无历史版本",
            description: "本章生成或发布后，可以在这里查看历史正文。",
            actions: []
          }}
        />
        {refresh}
      </>
    );
  return (
    <>
      <div className={styles["header"]}>
        <p className={styles["meta"]}>已加载 {versions.length} 个版本</p>
        {refresh}
      </div>
      <ol aria-label="版本列表" className={styles["versions"]}>
        {versions.map((item) => (
          <li key={item.sha} data-picked={selected === item}>
            <div>
              <div className={styles["actions"]}>
                <strong>{sources[item.source]}</strong>
                {item.sha === chapter.git_ref ? <span className={styles["current"]}>当前正式版</span> : null}
                <SessionDate instant={item.created_at} withTime />
              </div>
              <p>{item.message || "未提供版本说明"}</p>
              <code>{item.sha}</code>
              <p className={styles["meta"]}>作者 · {item.author_user_id ?? "未记录"}</p>
            </div>
            <button
              type="button"
              aria-pressed={selected === item}
              aria-label={`查看正文 ${item.sha}`}
              onClick={() => {
                setPicked(item.sha);
              }}
            >
              查看正文
            </button>
          </li>
        ))}
      </ol>
      {query.isError ? (
        <ReadFailure
          name="后续版本"
          error={query.error}
          retry={query.isFetchNextPageError ? query.loadMore : query.refetch}
        />
      ) : null}
      {query.hasNextPage && !query.isError ? (
        <button
          type="button"
          disabled={query.isFetching}
          onClick={() => {
            void query.loadMore().catch(() => undefined);
          }}
        >
          {query.isFetchingNextPage ? "正在加载…" : "加载更多版本"}
        </button>
      ) : null}
      {selectedSha ? (
        <VersionText
          key={selectedSha}
          input={{ chapter_id: chapterId, sha: selectedSha }}
          action={selected && interactive && query.isSuccess && !query.isFetching ? action : undefined}
        />
      ) : null}
      {versions.length >= 2 || (selection?.from && selection.from !== selection.to) ? (
        <ComparePicker versions={versions} chapterId={chapterId} selection={selection} />
      ) : null}
    </>
  );
}

function Explorer(props: Props): React.ReactElement {
  const [open, setOpen] = React.useState(false);
  const region = React.useId();
  return (
    <div className={styles["panel"]}>
      <div className={styles["header"]}>
        <h2>版本历史</h2>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={region}
          onClick={() => {
            setOpen((value) => !value);
          }}
        >
          {open ? "收起版本历史" : "查看版本历史"}
        </button>
      </div>
      <div id={region} hidden={!open}>
        {open ? <History key={props.selection?.key ?? "initial"} {...props} /> : null}
      </div>
    </div>
  );
}

export function VersionPanel(props: Props): React.ReactElement {
  return <Explorer key={`${props.projectId}:${props.chapter.id.toLowerCase()}`} {...props} />;
}
