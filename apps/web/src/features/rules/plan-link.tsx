/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：让作者选择并核实原章，确认后按稳定身份查回安排，未知结果只重新读取。
 */

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateChapterPlans } from "../../api/query-cache.ts";
import { z } from "zod";
import {
  ChapterCatalogSchema,
  PlanConfirmationSchema,
  PlanVersionSchema,
  MaterialEntrySchema,
  PlanDetailSchema,
  UuidSchema,
  createUuidV7,
  type ChapterCatalogResource,
  type RuleResource
} from "@narrative-maestro/shared";
import { defineEndpoint, requestJson, ApiError } from "../../api/client.ts";
import { createIdempotencyKey } from "../../api/idempotency.ts";
import { validateCursorPageMeta } from "../../api/cursor-page.ts";
import { fetchChapterDetail } from "../chapters/detail-api.ts";
import type { RuleSelectionSession } from "./selection-session.ts";
import styles from "./rules-workbench.module.css";

const read = { csrf: "none", idempotency: "forbidden", response: "json" } as const;
const target = z.strictObject({ projectId: UuidSchema, ruleId: UuidSchema });
function path({ projectId, ruleId }: z.infer<typeof target>): string {
  return `/api/v1/projects/${projectId}/materials/chapter_plan/${ruleId}`;
}
const catalog = defineEndpoint({
  method: "GET",
  path: (id) => "/api/v1/projects/" + id + "/catalog",
  requestSchema: UuidSchema,
  responseSchema: ChapterCatalogSchema,
  policy: read
});
const versions = defineEndpoint({
  method: "GET",
  path: (input) =>
    path(input) + "/versions?limit=100" + (input.cursor ? "&cursor=" + encodeURIComponent(input.cursor) : ""),
  requestSchema: target.extend({ cursor: z.string().nullable() }),
  responseSchema: z.array(MaterialEntrySchema).max(100),
  policy: read
});
const original = defineEndpoint({
  method: "GET",
  path: (input) => path(input) + "/versions/" + input.id,
  requestSchema: target.extend({ id: UuidSchema }),
  responseSchema: PlanDetailSchema,
  policy: read
});
const confirm = defineEndpoint({
  method: "POST",
  path: (input) => path(input) + "/confirmations",
  requestSchema: target.extend({ body: PlanConfirmationSchema }),
  body: ({ body }) => body,
  responseSchema: PlanVersionSchema,
  policy: { csrf: "required", idempotency: "required", response: "json" }
});
type Entry = ChapterCatalogResource["chapters"][number];
interface Selection {
  readonly chapter: Entry;
  readonly revision: number;
}
type View =
  | { kind: "idle" | "reading" | "saving" }
  | { kind: "error"; message: string }
  | { kind: "choice"; items: readonly Entry[]; selection?: Selection }
  | { kind: "linked"; chapter: Entry | undefined; revision: number; outline: string };
function label(row: Entry): string {
  return `目录第 ${row.effective_order} 篇 · 第 ${row.display_number} 章  ${row.title}`;
}
async function inspect(rule: Readonly<RuleResource>, signal: AbortSignal): Promise<View> {
  const context = { signal, traceId: createUuidV7() },
    scope = { projectId: rule.project_id, ruleId: rule.id };
  const {
    data: { chapters }
  } = await requestJson(catalog, { input: scope.projectId, context });
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const { data, page } = await requestJson(versions, { input: { ...scope, cursor }, context });
    const meta = validateCursorPageMeta(page, { limit: 100, ...(cursor ? { cursor } : {}) }, data.length);
    if (data.some((item) => item.kind !== "chapter_plan" || item.material_id !== scope.ruleId))
      throw new Error("安排身份不符");
    const link = data.find((item) => item.operation === "link");
    if (link) {
      const result = await requestJson(original, { input: { ...scope, id: link.id }, context });
      const detail = result.data;
      if (
        detail.id !== link.id ||
        detail.material_id !== rule.id ||
        detail.chapter_id !== link.chapter_id ||
        detail.revision !== link.revision ||
        detail.original.project_id !== rule.project_id
      )
        throw new Error("确认依据不符");
      return {
        kind: "linked",
        chapter: chapters.find((c) => c.chapter_id === link.chapter_id),
        revision: detail.revision,
        outline: detail.original.detailed_outline
      };
    }
    cursor = meta.next_cursor;
    if (cursor !== null) {
      if (seen.has(cursor)) throw new Error("安排历史游标重复");
      seen.add(cursor);
    }
  } while (cursor !== null);
  return { kind: "choice", items: chapters };
}
export function PlanLink({
  rule,
  session
}: Readonly<{ rule: Readonly<RuleResource>; session: RuleSelectionSession }>): React.ReactElement {
  const client = useQueryClient();
  const [view, setView] = React.useState<View>({ kind: "idle" });
  const pending = React.useRef<AbortController | null>(null);
  React.useLayoutEffect(
    () => () => {
      pending.current?.abort();
      pending.current = null;
    },
    []
  );
  function run(work: (signal: AbortSignal, assertActive: () => void) => Promise<View>, write = false): void {
    if (pending.current || !session.canWrite() || !session.isClean()) return;
    const controller = new AbortController();
    pending.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    const assertActive = (): void => {
      signal.throwIfAborted();
      if (!session.canWrite() || !session.isClean()) throw new Error("安排已变化");
    };
    setView({ kind: write ? "saving" : "reading" });
    void work(signal, assertActive)
      .finally(async () => {
        // 写入响应丢失或另一窗口抢先关联时，原位置也不再可靠。
        if (write) await invalidateChapterPlans(client, rule.project_id);
      })
      .then((next) => {
        assertActive();
        setView(next);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        const conflict = error instanceof ApiError && [404, 409].includes(error.httpStatus);
        setView({
          kind: "error",
          message: conflict
            ? "章节或安排已变化，请重新核对。"
            : write
              ? "还不能确定是否已关联，请查看关联结果。"
              : "暂时无法读取，请重新核对。"
        });
      })
      .finally(() => {
        if (pending.current === controller) pending.current = null;
      });
  }
  const check = (): void => {
    run((signal) => inspect(rule, signal));
  };
  if (view.kind === "linked")
    return (
      <div className={styles["binding"]}>
        <p role="status">{view.chapter ? "已关联" + label(view.chapter) : "已关联的章节暂不在目录里。"}</p>
        <details>
          <summary>关联时的第 {view.revision} 版安排</summary>
          <p className={styles["original"]}>{view.outline || "当时还没写细纲。"}</p>
        </details>
      </div>
    );
  if (view.kind === "choice") {
    const { items, selection } = view;
    return (
      <div className={styles["binding"]}>
        {items.length === 0 ? (
          <p>先建一章，再来关联这份安排。</p>
        ) : (
          <>
            <label>
              这份安排属于哪一章？
              <select
                value={selection?.chapter.chapter_id ?? ""}
                onChange={(e) => {
                  const item = items.find((c) => c.chapter_id === e.target.value);
                  if (!item) {
                    setView({ kind: "choice", items });
                    return;
                  }
                  run(async (signal) => {
                    const chapter = await fetchChapterDetail(
                      { chapter_id: item.chapter_id, include_content: "false" },
                      { signal, traceId: createUuidV7() }
                    );
                    if (
                      chapter.project_id !== rule.project_id ||
                      chapter.volume_id !== item.volume_id ||
                      chapter.title !== item.title
                    )
                      throw new Error("目录已变化");
                    return {
                      kind: "choice",
                      items,
                      selection: { chapter: item, revision: chapter.revision }
                    };
                  });
                }}
              >
                <option value="">选择章节</option>
                {items.map((row) => (
                  <option key={row.chapter_id} value={row.chapter_id}>
                    {label(row)}
                  </option>
                ))}
              </select>
            </label>
            {selection ? (
              <p>
                确认后，第 {rule.revision} 版安排将跟随《{selection.chapter.title}》移动。正文和定稿不会改变。
              </p>
            ) : null}
            <button
              type="button"
              disabled={!selection}
              onClick={() => {
                if (!selection) return;
                run(async (signal, assertActive) => {
                  const body = {
                    revision: rule.revision,
                    chapter_id: selection.chapter.chapter_id,
                    chapter_revision: selection.revision
                  };
                  const { data } = await requestJson(confirm, {
                    input: { projectId: rule.project_id, ruleId: rule.id, body },
                    context: {
                      signal,
                      traceId: createUuidV7(),
                      idempotencyKey: createIdempotencyKey("material.confirm")
                    },
                    assertActive
                  });
                  if (
                    data.material_id !== rule.id ||
                    data.revision !== body.revision ||
                    data.chapter_id !== body.chapter_id ||
                    data.chapter_revision !== body.chapter_revision
                  )
                    throw new Error("确认回执不符");
                  return {
                    kind: "linked",
                    chapter: selection.chapter,
                    revision: data.revision,
                    outline: rule.detailed_outline
                  };
                }, true);
              }}
            >
              确认关联
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => {
            setView({ kind: "idle" });
          }}
        >
          取消
        </button>
      </div>
    );
  }
  if (view.kind === "saving" || view.kind === "reading")
    return <p role="status">{view.kind === "saving" ? "正在关联…" : "正在核对章节…"}</p>;
  return (
    <div className={styles["binding"]}>
      {view.kind === "error" ? <p role="alert">{view.message}</p> : null}
      <button type="button" onClick={check}>
        {view.kind === "error" ? "重新核对关联" : "查看或关联章节"}
      </button>
    </div>
  );
}
