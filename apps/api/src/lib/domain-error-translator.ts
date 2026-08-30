/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供领域错误到 API 错误的转换能力及其 API 层边界。
 */

/**
 * DomainError（core，传输无关）→ AppError（apps/api，HTTP 边界行为类）的翻译（契约 §10）。
 *
 * 为什么需要：core service 拒绝业务时抛 DomainError（携稳定 ErrorCode + params + httpStatus），但它不是
 * apps/api 的 AppError，全局 onError 不认识 → 会被当未预期错误吞成 500。边界把它翻成等价 AppError，
 * 再交给 onError 统一产出 ErrorResponse。这条「边界翻译」由 domain-error-boundary 中间件集中调用。
 *
 * `ConflictDomainError` 是唯一允许把 ConflictErrorCode 带到 HTTP 边界的域错误：它在类型上强制携带
 * current。普通 DomainError 若误用了该子集，说明生产路径违反契约，必须 fail closed 为 500，不能产出
 * 缺 current 的畸形 409。project.title_conflict / chapter.number_conflict 等唯一冲突不在该子集，仍按
 * 普通 AppError 映射。
 */
import { CONFLICT_ERROR_CODES } from "@narrative-maestro/shared";
import type { ConflictErrorCode } from "@narrative-maestro/shared";
import { ConflictDomainError, ContentSafetyDomainError, DomainError } from "@narrative-maestro/core";

import { AppError, ConflictError, ContentSafetyError } from "./app-error.ts";

const conflictErrorCodes: ReadonlySet<string> = new Set(CONFLICT_ERROR_CODES);

function isConflictDomainError(err: DomainError): err is ConflictDomainError<ConflictErrorCode> {
  return err instanceof ConflictDomainError;
}

export function translateDomainError(err: DomainError): AppError {
  if (err instanceof ContentSafetyDomainError) {
    // err.code 已收窄到内容安全子集（blocked / revert_blocked）：透传给 ContentSafetyError 以驱动前端引导分流（#99）。
    return new ContentSafetyError(err.code, err.blockedTerms, err.blockedTermsTruncated, {
      params: err.params,
      httpStatus: err.httpStatus,
      logMessage: err.message,
      cause: err
    });
  }
  if (isConflictDomainError(err)) {
    return new ConflictError(err.code, err.current, {
      params: err.params,
      httpStatus: err.httpStatus,
      logMessage: err.message,
      cause: err
    });
  }

  // 防御网：ConflictErrorCode 的 HTTP 响应必须有可信 current。错误地用普通 DomainError 构造时，宁可
  // 响亮暴露为内部错误，也不把不完整的 409 契约交给客户端或冻结进幂等 replay。
  if (conflictErrorCodes.has(err.code)) {
    return new AppError("system.unknown", {
      logMessage: `ConflictErrorCode ${err.code} 缺少 current：必须使用 ConflictDomainError`,
      cause: err
    });
  }

  return new AppError(err.code, {
    params: err.params,
    // 保留 DomainError 的 httpStatus（一般等于 ERROR_HTTP_STATUS[code]，但允许 service 覆盖）。
    httpStatus: err.httpStatus,
    logMessage: err.message,
    cause: err
  });
}

// 类型守卫：供中间件判定捕获到的是否 DomainError（来自 core），是则翻译，否则原样上抛。
export function isDomainError(err: unknown): err is DomainError {
  return err instanceof DomainError;
}
