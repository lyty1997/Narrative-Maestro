/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义只读系统扫描的最小自动审核请求工作项。
 */

import type { Page, PageQuery } from "../context.ts";
import type { ReviewAutoRequestedV1 } from "../domain/auto-review-events.ts";

export interface AutoReviewWorkItem {
  readonly requestId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly chapterId: string;
  readonly userId: string;
  readonly payload: ReviewAutoRequestedV1;
}

export interface InvalidAutoReviewScanItem {
  readonly requestId: string;
  readonly tenantId: string;
  readonly reason: "invalid_request" | "invalid_settlement";
}

export interface SettledAutoReviewScanItem {
  readonly requestId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly generation: string;
}

/** 旧版本终态的受租户约束复核；连接与任务生命周期由实现持有。 */
export interface AutoReviewSettlementSource {
  reconcile(item: Readonly<SettledAutoReviewScanItem>): Promise<boolean>;
  close(): Promise<void>;
}

export interface AutoReviewScanPage extends Page<AutoReviewWorkItem> {
  readonly invalid: readonly InvalidAutoReviewScanItem[];
  readonly settled: readonly SettledAutoReviewScanItem[];
}

/** 仅在 system pool 暴露只读 workset；具体业务请求仍须回到 tenant transaction 重新校验。 */
export interface AutoReviewScanRepository {
  listUnsettledAutoReviewRequests(input: Readonly<PageQuery>): Promise<AutoReviewScanPage>;
  /** 定向唤醒使用与分页扫描完全相同的结算校验；null 表示不存在或已结算。 */
  findUnsettledAutoReviewRequest(
    requestId: string
  ): Promise<
    | { readonly kind: "item"; readonly item: AutoReviewWorkItem }
    | { readonly kind: "invalid"; readonly item: InvalidAutoReviewScanItem }
    | null
  >;
}

/** 协调器只持有只读扫描端口；底层 system 连接的生存期由该端口负责。 */
export interface AutoReviewScanSource {
  withScan<T>(fn: (repository: AutoReviewScanRepository) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export type AutoReviewScanFailureReason = "unavailable" | "deadline" | "role_invalid" | "closed";

/** 只暴露固定安全原因；原始连接错误不进入协调器日志。 */
export class AutoReviewScanFailure extends Error {
  constructor(
    readonly reason: AutoReviewScanFailureReason,
    cause?: unknown
  ) {
    super(`自动审核扫描失败: ${reason}`, cause === undefined ? undefined : { cause });
    this.name = "AutoReviewScanFailure";
  }
}
