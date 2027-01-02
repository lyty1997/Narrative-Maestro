"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按原章读取本章安排，统一编辑、生成、发布和回退操作的授权快照。
 */

import {
  ChapterPlanSchema,
  UuidSchema,
  type ChapterPlan,
  type ChapterResource
} from "@narrative-maestro/shared";
import { queryOptions, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { defineEndpoint, requestJson } from "../../api/client.ts";
import { freezeOperationJson } from "../../api/operation-utils.ts";
import {
  queryReadSignal,
  readCommittedQuery,
  readWithQuerySignal,
  UncommittedQueryError
} from "../../api/query-cache.ts";
import { qk } from "../../api/query-keys.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { queryInvalidationGeneration } from "../../api/query-policy.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import { useViewRefetch } from "../../api/use-view-refetch.ts";
import { RuleListIdentityError } from "./api.ts";

const endpoint = defineEndpoint({
  method: "GET",
  path: (id) => "/api/v1/chapters/" + id + "/plan",
  requestSchema: UuidSchema,
  responseSchema: ChapterPlanSchema,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});

type Chapter = Readonly<Pick<ChapterResource, "project_id" | "id" | "volume_id" | "chapter_number">>;

export function matchesChapterPlan(plan: ChapterPlan, chapter: Chapter): boolean {
  return (
    plan.project_id.toLowerCase() === chapter.project_id.toLowerCase() &&
    plan.chapter_id.toLowerCase() === chapter.id.toLowerCase() &&
    (plan.match !== "position" ||
      (plan.rule.volume_id.toLowerCase() === chapter.volume_id.toLowerCase() &&
        plan.rule.chapter_number === chapter.chapter_number))
  );
}

function key(chapter: Chapter) {
  return qk.chapterRule(chapter.project_id.toLowerCase(), chapter.id.toLowerCase());
}

// 手动写入缓存、失效后回滚和被替换的查询均不能证明安排仍属于本章。
const reads = new WeakMap<object, { generation: number; data: ChapterPlan }>();
function options({ project_id, id, chapter_number, volume_id }: Chapter) {
  const chapter = { project_id, id, chapter_number, volume_id };
  const context = createQueryOperationContextOwner();
  return queryOptions({
    queryKey: key(chapter),
    queryFn: async ({ client, queryKey, signal }) => {
      const entry = client.getQueryCache().find({ queryKey, exact: true });
      const generation = entry && queryInvalidationGeneration(client, entry);
      if (!entry || generation === undefined || isRetiredSessionQueryClient(client))
        throw new UncommittedQueryError("本章安排读取已失效");
      reads.delete(entry);
      const { data } = await requestJson(endpoint, {
        input: queryKey[4],
        context: context(queryReadSignal({ client, queryKey, signal }))
      });
      signal.throwIfAborted();
      if (
        isRetiredSessionQueryClient(client) ||
        queryInvalidationGeneration(client, entry) !== generation ||
        client.getQueryCache().find({ queryKey, exact: true }) !== entry
      )
        throw new UncommittedQueryError("读取期间本章安排已变化");
      if (!matchesChapterPlan(data, chapter)) throw new RuleListIdentityError("安排与原章不符");
      freezeOperationJson(data);
      reads.set(entry, { generation, data });
      return data;
    },
    structuralSharing: false
  });
}

export function readCurrentChapterPlan(client: QueryClient, chapter: Chapter): ChapterPlan | undefined {
  const entry = client.getQueryCache().find({ queryKey: key(chapter), exact: true });
  if (
    !entry ||
    isRetiredSessionQueryClient(client) ||
    entry.state.status !== "success" ||
    entry.state.fetchStatus !== "idle" ||
    entry.state.isInvalidated
  )
    return;
  const read = reads.get(entry);
  if (
    read &&
    read.generation === queryInvalidationGeneration(client, entry) &&
    read.data === entry.state.data &&
    matchesChapterPlan(read.data, chapter)
  )
    return read.data;
}

export function precedingChapterRuleRead(
  client: QueryClient,
  chapter: Chapter
): Promise<unknown> | undefined {
  const query = client.getQueryCache().find({ queryKey: key(chapter), exact: true });
  return query?.state.fetchStatus === "idle" ? undefined : query?.promise;
}

export async function readFreshChapterPlan(
  client: QueryClient,
  chapter: Chapter,
  signal: AbortSignal
): Promise<ChapterPlan> {
  signal.throwIfAborted();
  if (isRetiredSessionQueryClient(client)) throw new DOMException("会话已轮换", "AbortError");
  const request = options(chapter);
  const exact = { queryKey: request.queryKey, exact: true };
  await client.cancelQueries(exact);
  signal.throwIfAborted();
  await client.invalidateQueries({ ...exact, refetchType: "none" });
  const plan = await readCommittedQuery(client, request.queryKey, () =>
    readWithQuerySignal(client, exact, signal, () => client.query(request))
  );
  signal.throwIfAborted();
  if (readCurrentChapterPlan(client, chapter) !== plan) throw new UncommittedQueryError("本章安排已被替换");
  return plan;
}

export function useChapterPlan({ project_id, id, chapter_number, volume_id }: Chapter) {
  const client = useQueryClient();
  const scope = useMemo(
    () => ({ project_id, id, chapter_number, volume_id }),
    [project_id, id, chapter_number, volume_id]
  );
  const request = useMemo(() => options(scope), [scope]);
  const query = useQuery({ ...request, enabled: () => !isRetiredSessionQueryClient(client) });
  const refetch = useViewRefetch(client, project_id, request.queryKey, query.refetch);
  const readCurrent = useCallback(() => readCurrentChapterPlan(client, scope), [client, scope]);
  const plan = query.data === undefined ? undefined : readCurrent();
  return { ...query, refetch, plan, readCurrent };
}
