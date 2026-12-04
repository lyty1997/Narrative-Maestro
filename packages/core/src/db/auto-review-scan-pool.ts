/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供自动审核专用的系统只读扫描池。
 */

import { PgAutoReviewScanRepository } from "../repositories/pg/auto-review-scan-repository.ts";
import type { AutoReviewScanSource } from "../repositories/auto-review-scan-repository.ts";
import { createAutoReviewBoundedPool } from "./auto-review-bounded-pool.ts";
import type { AutoReviewPoolOptions } from "./auto-review-bounded-pool.ts";
import type { DbPoolConfig } from "./client.ts";

export type AutoReviewScanPoolOptions = AutoReviewPoolOptions;

/** 每个协调器独占最多一条 system 连接，仓储只暴露最小只读工作集。 */
export function createAutoReviewScanPool(
  config: Readonly<DbPoolConfig>,
  options: Readonly<AutoReviewScanPoolOptions> = {}
): AutoReviewScanSource {
  const pool = createAutoReviewBoundedPool(
    config,
    {
      databaseUrl: config.systemDatabaseUrl,
      applicationName: "nm-auto-review",
      label: "自动审核扫描池",
      bypassRls: true,
      readOnly: true
    },
    options
  );
  return {
    withScan: (fn) => pool.run((tx) => fn(new PgAutoReviewScanRepository(tx))),
    close: () => pool.close()
  };
}
