/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：共用作者已收到的建议分页和防重检查，关闭或换账号后丢弃迟到响应。
 */

"use client";
import * as React from "react";
import type { CliContributionReceipt } from "@narrative-maestro/shared";
import { presentApiError } from "../../api/errors.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { contributionPage, type HistoryFilter } from "./history-api.ts";
import type { CliLifetime } from "./lifetime.ts";

type Owner = Pick<CliLifetime, "check" | "signal">;
export function reading(owner: Owner, controller: AbortController) {
  owner.check();
  const signal = AbortSignal.any([owner.signal, controller.signal]);
  const context = createQueryOperationContextOwner()(AbortSignal.any([signal, AbortSignal.timeout(20000)]));
  return { signal, context };
}

export function useContributions(projectId: string, filter: HistoryFilter, owner: Owner) {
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

  function more() {
    if (next && !busy) {
      setBusy(true);
      setCursor(next);
    }
  }
  return { rows, next, busy, error, more };
}
