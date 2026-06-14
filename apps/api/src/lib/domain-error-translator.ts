/**
 * DomainError（core，传输无关）→ AppError（apps/api，HTTP 边界行为类）的翻译（契约 §10）。
 *
 * 为什么需要：core service 拒绝业务时抛 DomainError（携稳定 ErrorCode + params + httpStatus），但它不是
 * apps/api 的 AppError，全局 onError 不认识 → 会被当未预期错误吞成 500。边界把它翻成等价 AppError，
 * 再交给 onError 统一产出 ErrorResponse。这条「边界翻译」由 domain-error-boundary 中间件集中调用。
 *
 * M1 的 409（project.title_conflict / chapter.number_conflict）是「唯一冲突」，不在 ConflictErrorCode 子集
 * （那是 revision 冲突，要回带 current 快照），故按普通 AppError 映射、不带 current。
 */
import { DomainError } from "@narrative-maestro/core";

import { AppError } from "./app-error.ts";

export function translateDomainError(err: DomainError): AppError {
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
