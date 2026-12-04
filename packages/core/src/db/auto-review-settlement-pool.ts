/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：有界复核旧应用留下的自动审核终态。
 */

import type { AutoReviewSettlementSource } from "../repositories/auto-review-scan-repository.ts";
import { reconcileAutoReviewWorkset } from "../repositories/pg/auto-review-workset.ts";
import { createAutoReviewBoundedPool } from "./auto-review-bounded-pool.ts";
import type { AutoReviewPoolOptions } from "./auto-review-bounded-pool.ts";
import type { DbPoolConfig } from "./client.ts";
import { setTenantSession } from "./raw-sql.ts";

/** 懒建独占 app-role 池；只暴露终态复核，不能用于其他业务写。 */
export function createAutoReviewSettlementPool(
  config: Readonly<DbPoolConfig>,
  options: Readonly<AutoReviewPoolOptions> = {}
): AutoReviewSettlementSource {
  const pool = createAutoReviewBoundedPool(
    config,
    {
      databaseUrl: config.appDatabaseUrl,
      applicationName: "nm-auto-review-settlement",
      label: "自动审核终态复核池",
      bypassRls: false,
      readOnly: false
    },
    options
  );
  return {
    reconcile: (item) =>
      pool.run(async (tx, assertActive) => {
        await setTenantSession(tx, { tenantId: item.tenantId, userId: item.userId });
        assertActive();
        return reconcileAutoReviewWorkset(tx, item.requestId, item.generation, assertActive);
      }),
    close: () => pool.close()
  };
}
