/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只读核对同一范围各页的授权状态与截止，不采集网页活动。
 */

import type { CliGrant } from "@narrative-maestro/shared";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { grantPage } from "./api.ts";
import { catalogPage } from "./catalog-api.ts";
import { pages } from "./materials.ts";

export type GrantClock = Pick<CliGrant, "state" | "expires_at">;

export async function readClocks(
  scope: string,
  signal: AbortSignal
): Promise<ReadonlyMap<string, GrantClock>> {
  const context = createQueryOperationContextOwner()(signal);
  let observed: string | null | undefined;
  const entries = await pages(async ({ cursor }) => {
    const page =
      scope === "catalog"
        ? await catalogPage(cursor ?? null, context)
        : await grantPage(scope, cursor ?? null, context);
    if ("activeId" in page) {
      if (observed !== undefined && page.activeId !== observed) throw new Error("授权列表已变化");
      observed = page.activeId;
    }
    return {
      items: page.items.map(({ grant_id, state, expires_at }) => ({ id: grant_id, state, expires_at })),
      next_cursor: page.next
    };
  });
  if (observed && !entries.some((item) => item.id === observed && item.state === "active"))
    throw new Error("授权列表已变化");
  return new Map(entries.map(({ id, state, expires_at }) => [id, { state, expires_at }]));
}
