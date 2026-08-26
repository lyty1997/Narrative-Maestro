/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义各 Agent Gateway 成功与失败路径共用的最终物理调用身份。
 */

import type { UUIDv7 } from "@narrative-maestro/shared";

/** 后续协议或业务校验失败时，仍可精确关联 Gateway 已完成的最后一次物理 attempt。 */
export interface GatewayAttemptEvidence {
  readonly callId: UUIDv7;
  readonly attemptNo: number;
  readonly retryCount: number;
}
