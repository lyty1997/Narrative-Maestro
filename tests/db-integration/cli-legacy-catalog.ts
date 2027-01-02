/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：隔离库用原领域事务构造升级前的书目记录，现行 HTTP 入口仍须拒绝新签发。
 */

import { createHash } from "node:crypto";
import { webSessionKey } from "@narrative-maestro/core";
import { catalogResource } from "../../apps/api/src/lib/wire/cli-mapper.ts";
import type { CliAuthor, CliFixture } from "./cli-fixture.ts";

export async function legacyCatalog(
  f: CliFixture,
  a: CliAuthor,
  request: { pair_code: string; project_ids: string[]; session_id?: string },
  key: string
) {
  const outcome = await f.cliService.catalog.authorize(
    { tenantId: a.tenantId, userId: a.userId },
    createHash("sha256").update(webSessionKey(a.token)).digest("hex"),
    {
      pairCode: request.pair_code,
      projectIds: request.project_ids.map((id) => id.toLowerCase()),
      ...(request.session_id && { pairSessionId: request.session_id })
    },
    { operationType: "cli.catalog.authorize", idempotencyKey: key }
  );
  return outcome.replayed
    ? { status: outcome.responseStatus, body: { data: outcome.responseBody } }
    : { status: 201, body: { data: catalogResource(outcome.result) } };
}
