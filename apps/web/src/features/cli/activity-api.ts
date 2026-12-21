/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只向网页活动端点发送原范围和授权引用，列表回读只保留状态与截止。
 */

import {
  CLI_GRANT_ACTIVITY_PATH,
  CliGrantActivitySchema,
  CliGrantActivityResultSchema,
  type CliGrant
} from "@narrative-maestro/shared";
import { defineEndpoint, requestJson } from "../../api/client.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { grantPage } from "./api.ts";
import { catalogPage } from "./catalog-api.ts";
import { cliMutation, type CliLifetime } from "./lifetime.ts";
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

const activity = defineEndpoint({
  method: "POST",
  requestSchema: CliGrantActivitySchema,
  path: () => CLI_GRANT_ACTIVITY_PATH,
  body: (input) => input,
  responseSchema: CliGrantActivityResultSchema,
  policy: { csrf: "required", idempotency: "required", response: "json" }
});

export async function reportActivity(scope: string, grant_id: string, owner: CliLifetime): Promise<void> {
  const operation = cliMutation(owner, "cli.grant.activity");
  // 旧回执只陈述签收时的结果。即使 updated 为真也不能据此改写显示的截止。
  await requestJson(activity, {
    input:
      scope === "catalog"
        ? { scope: "catalog", grant_id }
        : { scope: "project", project_id: scope, grant_id },
    ...operation
  });
}
