/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在章节工作台按明确 SHA 浏览历史版本，独立选择差异方向和已读取的目标。
 */

"use client";

import * as React from "react";
import { AppState } from "../../ui/app-state.tsx";
import { scrollToPanel, usePanelFocus } from "../../ui/use-form-focus.ts";
import { formatSessionDate, SessionDate } from "../auth/session-date.tsx";
import { useAuthSession } from "../auth/provider.tsx";
import type { ChapterDetailSlotProps } from "../chapters/chapter-detail.tsx";
import { CopyText } from "./copy-text.tsx";
import { type HistoryItem } from "./api.ts";
import {
  ReadFailure,
  sources,
  versionNote,
  VersionDiff,
  VersionText,
  Waiting,
  type VersionAction
} from "./version-evidence.tsx";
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
function VersionInfo({ item }: Readonly<{ item: HistoryItem }>): React.ReactElement {
  const note = versionNote(item);
  return (
    <>
      <p>{note || "未填写备注"}</p>
      <details className={styles["meta"]}>
        <summary>版本详情</summary>
        <p>
          版本编号 · <code>{item.sha}</code>
        </p>
        <p>作者编号 · {item.author_user_id ?? "未记录"}</p>
        {note !== item.message ? <CopyText text={item.message} label="复制原始记录" /> : null}
      </details>
    </>
  );
}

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
  const { state } = useAuthSession();
  const difference = usePanelFocus<HTMLDivElement>();
  if (state.kind !== "authenticated") return <></>;
  const seen = new Map<string, number>();
  const choices = versions.map((item) => {
    const when = formatSessionDate(item.created_at, state.session.user.timezone, "-", true);
    const key = sources[item.source] + " · " + when;
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    const label = count === 1 ? key : key + "（" + String(count) + "）";
    return { sha: item.sha, label };
  });
  const has = (sha: string): boolean => choices.some((version) => version.sha === sha);
  if (changed?.from && !has(changed.from)) choices.push({ sha: changed.from, label: "恢复前" });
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
              {item.label}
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
            difference.focus();
          }}
        >
          查看差异
        </button>
      </div>
      {!compare && (from || to) ? (
        <details className={styles["direction"]}>
          <summary>查看已选的版本编号</summary>
          <code aria-label="已选择的版本方向">
            {from || "未选起点"} → {to || "未选终点"}
          </code>
        </details>
      ) : null}
      {from && to && from === to ? <p role="status">请选择两个不同的版本。</p> : null}
      {compare && valid ? (
        <div ref={difference.panel} tabIndex={-1}>
          <VersionDiff key={`${from}:${to}`} input={{ chapter_id: chapterId, base: from, head: to }} />
        </div>
      ) : null}
    </>
  );
}

function History({ chapter, interactive, action, selection }: Props): React.ReactElement {
  const chapterId = chapter.id.toLowerCase();
  const query = useVersions(chapterId);
  const [picked, setPicked] = React.useState<string | null>(selection?.to ?? null);
  const { versions } = query;
  const reading = usePanelFocus<HTMLDivElement>();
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
            description: "保存为正式版后，就能在这里查看以前的稿子。",
            actions: []
          }}
        />
        {refresh}
      </>
    );
  return (
    <>
      <div className={styles["header"]}>
        <p className={styles["meta"]}>已显示 {versions.length} 个版本</p>
        {refresh}
      </div>
      <ol aria-label="版本列表" className={styles["versions"]}>
        {versions.map((item, index) => (
          <li key={item.sha} data-picked={selected === item}>
            <div>
              <div className={styles["actions"]}>
                <strong>{sources[item.source]}</strong>
                {item.sha === chapter.git_ref ? <span className={styles["current"]}>当前正式版</span> : null}
                <SessionDate instant={item.created_at} withTime />
              </div>
              <VersionInfo item={item} />
            </div>
            <button
              type="button"
              aria-pressed={selected === item}
              aria-label={`查看正文 · ${sources[item.source]} · 列表第 ${index + 1} 条`}
              onClick={() => {
                setPicked(item.sha);
                reading.focus();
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
        <div ref={reading.panel} tabIndex={-1}>
          <VersionText
            key={selectedSha}
            input={{ chapter_id: chapterId, sha: selectedSha }}
            action={selected && interactive && query.isSuccess && !query.isFetching ? action : undefined}
          />
        </div>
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
  const panel = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    if (open) scrollToPanel(panel.current);
  }, [open]);
  return (
    <div className={styles["panel"]} ref={panel}>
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
