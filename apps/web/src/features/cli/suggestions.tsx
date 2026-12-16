"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在作者当前登录和作品范围内查找已收建议，逐项核对来源、版本和全文。
 */

import * as React from "react";
import {
  CliOperationIdSchema,
  type CliContributionDetail,
  type CliContributionReceipt
} from "@narrative-maestro/shared";
import { presentApiError } from "../../api/errors.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { contributionDetail, contributionPage, type HistoryFilter } from "./history-api.ts";
import type { CliLifetime } from "./lifetime.ts";
import { materialKey, materialLabel, type SelectionMenu } from "./materials.ts";
import styles from "./assistant.module.css";

interface Props {
  readonly owner: CliLifetime;
  readonly projectId: string;
  readonly menu: SelectionMenu | null;
  readonly back: () => void;
}
const sources = { draft: "外部助手起草", review_note: "外部审阅意见", discussion: "外部助手的讨论建议" };
function targetName(id: string | null, menu: SelectionMenu | null): string {
  if (!id) return "全书讨论";
  return menu?.targets.find((t) => t.id === id)?.label ?? "指定章节";
}
function received(when: string): string {
  return new Date(when).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "medium", hour12: false });
}
function reading(owner: CliLifetime, controller: AbortController) {
  owner.check();
  const signal = AbortSignal.any([owner.signal, controller.signal]);
  const context = createQueryOperationContextOwner()(AbortSignal.any([signal, AbortSignal.timeout(20000)]));
  return { signal, context };
}
function ReadSuggestion({
  projectId,
  menu,
  owner,
  receipt,
  back
}: Props & { receipt: CliContributionReceipt }): React.ReactElement {
  const [suggestion, setSuggestion] = React.useState<CliContributionDetail | null>(null);
  const [error, setError] = React.useState("");
  const start = React.useRef<HTMLButtonElement>(null);
  React.useLayoutEffect(() => {
    start.current?.focus();
    start.current?.closest("dialog")?.scrollTo(0, 0);
  }, []);
  React.useEffect(() => {
    let controller = new AbortController();
    const read = (): void => {
      if (owner.signal.aborted) return;
      controller.abort();
      controller = new AbortController();
      setSuggestion(null);
      setError("");
      const { signal, context } = reading(owner, controller);
      void contributionDetail(projectId, receipt, context)
        .then((item) => {
          if (signal.aborted) return;
          owner.check();
          setSuggestion(item);
          setError("");
        })
        .catch((reason: unknown) => {
          if (signal.aborted) return;
          setSuggestion(null);
          setError(presentApiError(reason).message);
        });
    };
    read();
    window.addEventListener("focus", read);
    return () => {
      window.removeEventListener("focus", read);
      controller.abort();
    };
  }, [projectId, owner, receipt]);
  return (
    <section className={styles["stack"]} aria-label="建议详情">
      <div>
        <button ref={start} type="button" onClick={back}>
          返回建议列表
        </button>
      </div>
      <div>
        <h3>{sources[receipt.kind]}</h3>
        <p className={styles["muted"]}>
          {targetName(receipt.chapter_id, menu)} · {received(receipt.created_at)} 收到
        </p>
      </div>
      {error ? (
        <p role="alert">{error}</p>
      ) : !suggestion ? (
        <p role="status">正在核对原稿…</p>
      ) : (
        <>
          {suggestion.stale ? (
            <p role="status" className={styles["warning"]}>
              原稿或材料有变化，这份建议针对之前的版本。
            </p>
          ) : null}
          <div>
            <h4>你当时的问题</h4>
            <p className={styles["original"]}>{suggestion.question}</p>
          </div>
          <div>
            <h4>当时交给助手的材料</h4>
            {suggestion.materials.length ? (
              <ul>
                {suggestion.materials.map((m) => (
                  <li key={materialKey(m)}>{materialLabel(m, menu?.choices ?? [], menu?.targets)}</li>
                ))}
              </ul>
            ) : (
              <p>只发了问题，没有交出原文。</p>
            )}
          </div>
          <div>
            <h4>收到的内容</h4>
            <p className={styles["muted"]}>
              {receipt.kind === "review_note"
                ? "仅供参考，不代替站内审核或你的决定。"
                : "交回时已单独保存，未改动你的稿件。"}
            </p>
          </div>
          <div className={styles["manuscript"]} role="document" aria-label="建议原文">
            {suggestion.text}
          </div>
        </>
      )}
    </section>
  );
}
interface ResultsProps extends Omit<Props, "back"> {
  readonly filter: HistoryFilter;
  readonly open: (receipt: CliContributionReceipt) => void;
}
function Results({ projectId, filter, menu, owner, open }: ResultsProps): React.ReactElement {
  const [rows, setRows] = React.useState<CliContributionReceipt[]>([]);
  const [cursor, setCursor] = React.useState<string | null>(null);
  const [next, setNext] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(true);
  const [error, setError] = React.useState("");
  const visited = React.useRef(new Set<string>());
  const seen = React.useRef(new Set<string>());
  React.useEffect(() => {
    const controller = new AbortController();
    const { signal, context } = reading(owner, controller);
    void contributionPage(projectId, filter, cursor, context)
      .then((page) => {
        if (signal.aborted) return;
        owner.check();
        if (
          (page.next && visited.current.has(page.next)) ||
          page.items.some((row) => seen.current.has(row.contribution_id))
        )
          throw new Error("建议列表已变化");
        for (const row of page.items) seen.current.add(row.contribution_id);
        if (page.next) visited.current.add(page.next);
        setRows((existing) => [...existing, ...page.items]);
        setNext(page.next);
      })
      .catch((reason: unknown) => {
        if (signal.aborted) return;
        setRows([]);
        setNext(null);
        setError(presentApiError(reason).message + " 请重新查找。");
      })
      .finally(() => {
        if (!signal.aborted) setBusy(false);
      });
    return () => {
      controller.abort();
    };
  }, [projectId, filter, cursor, owner]);
  return (
    <div className={styles["results"]}>
      {error ? <p role="alert">{error}</p> : null}
      {rows.map((row) => (
        <button
          key={row.contribution_id}
          type="button"
          className={styles["suggestion"]}
          onClick={() => {
            open(row);
          }}
        >
          <span>
            <strong>{sources[row.kind]}</strong>
            <span>{targetName(row.chapter_id, menu)}</span>
            <small>{received(row.created_at)}</small>
          </span>
          <span aria-hidden="true">查看 ›</span>
        </button>
      ))}
      {busy ? <p role="status">正在查找…</p> : null}
      {!busy && !error && !rows.length ? (
        <p role="status">
          {filter.chapterId || filter.operationId
            ? "没找到符合条件的建议。请核对章节或操作号。"
            : "这本书还没收到建议。助手交回后，点「查找」即可查看。"}
        </p>
      ) : null}
      {next ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setCursor(next);
          }}
        >
          查看更多建议
        </button>
      ) : null}
    </div>
  );
}
export function Suggestions(props: Props): React.ReactElement {
  const { menu, back } = props;
  const [chapterId, setChapterId] = React.useState("");
  const [number, setNumber] = React.useState("");
  const [error, setError] = React.useState("");
  const [filter, setFilter] = React.useState<HistoryFilter | null>({ chapterId: null, operationId: null });
  const [revision, setRevision] = React.useState(0);
  const [selected, setSelected] = React.useState<CliContributionReceipt | null>(null);
  const start = React.useRef<HTMLButtonElement>(null);
  const last = React.useRef<HTMLButtonElement | null>(null);
  React.useLayoutEffect(() => {
    if (selected) return;
    if (last.current?.isConnected) last.current.focus();
    else {
      start.current?.focus();
      start.current?.closest("dialog")?.scrollTo(0, 0);
    }
  }, [selected]);
  const changing = (): void => {
    setError("");
    setFilter(null);
  };
  return (
    <>
      <div hidden={selected !== null}>
        <section className={styles["stack"]} aria-label="外部助手的建议">
          <div className={styles["historyBar"]}>
            <h3>外部助手的建议</h3>
            <button type="button" onClick={back} ref={start}>
              返回授权
            </button>
          </div>
          <form
            className={styles["filters"]}
            onSubmit={(event) => {
              event.preventDefault();
              const checked = CliOperationIdSchema.nullable().safeParse(number.trim() || null);
              if (!checked.success) {
                setError("请粘贴交稿时的完整操作号，或留空查看全部。");
                return;
              }
              setError("");
              setFilter({ chapterId: chapterId || null, operationId: checked.data });
              setRevision((v) => v + 1);
            }}
          >
            <label>
              按章节查找
              <select
                value={chapterId}
                onChange={(e) => {
                  changing();
                  setChapterId(e.target.value);
                }}
              >
                <option value="">全书</option>
                {menu?.targets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              操作号（可选）
              <input
                value={number}
                onChange={(e) => {
                  changing();
                  setNumber(e.target.value);
                }}
                placeholder="粘贴交稿时的操作号"
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <button type="submit" className={styles["primary"]}>
              查找
            </button>
          </form>
          {error ? <p role="alert">{error}</p> : null}
          {filter ? (
            <Results
              {...props}
              key={revision}
              filter={filter}
              open={(row) => {
                last.current =
                  document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
                setSelected(row);
              }}
            />
          ) : null}
        </section>
      </div>
      {selected ? (
        <ReadSuggestion
          {...props}
          receipt={selected}
          back={() => {
            setSelected(null);
          }}
        />
      ) : null}
    </>
  );
}
