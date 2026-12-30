/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供业务操作的 JSON 语义比较、快照冻结与可取消等待基元。
 */

import { requestTimeout } from "./request-timeout.ts";
import { ERROR_HTTP_STATUS, type ErrorCode } from "@narrative-maestro/shared";
import { ApiClientContractError, ApiError, type RequestGuard } from "./client.ts";

const RESPONSE_FAILURES = new Set([
  "unexpected_content_type",
  "malformed_json",
  "malformed_success_envelope",
  "malformed_error_envelope"
]);
const WRITE_TIMEOUT_MS = 30_000;

/** 设备休眠时部分浏览器会暂停单调时钟，系统时钟又可回拨。任一时钟到期即停止。 */
export function operationTimeRemaining(durationMs: number): () => number {
  const wall = Date.now() + durationMs;
  const monotonic = performance.now() + durationMs;
  return () => Math.ceil(Math.min(wall - Date.now(), monotonic - performance.now()));
}

export class WriteTimeoutError extends Error {
  override readonly name = "WriteTimeoutError";
}

/** 只解析用户编辑的 JSON。历史快照仍按原有读取合同处理，避免未编辑字段阻塞其他修改。 */
export function parseFormJsonObject(
  text: string,
  field: string,
  InputError: new (message: string) => Error
): Record<string, unknown> {
  const invalid = () => new InputError(`暂时无法读取${field}，请重新打开后再试。`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, (_key: string, value: unknown) => {
      // 嵌套的长编号在 JSON.parse 时就可能被舍入，不能再用它比较草稿或生成写入身份。
      if (typeof value === "number" && Number.isInteger(value) && !Number.isSafeInteger(value))
        throw new InputError(`${field}中有一串过长的数字，无法原样保存。`);
      return value;
    });
  } catch (error: unknown) {
    if (error instanceof InputError) throw error;
    throw invalid();
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw invalid();
  return parsed as Record<string, unknown>;
}

/** 每次尝试独立计数。首次发送前及 CSRF 明确拒绝后，只有预备读取在途。 */
export class WriteDispatch {
  private started = false;

  get mayHaveWritten(): boolean {
    return this.started;
  }

  guard(assertActive: () => void): RequestGuard {
    // 不报告请求阶段的执行器一经调用就可能已发送，不能仅凭网络错误解除冻结。
    this.started = true;
    return (stage) => {
      if (stage === "preparing") this.started = false;
      assertActive();
      if (stage === "sending") this.started = true;
    };
  }
}

/** 本地等待有界，超时后根据发送阶段判断是否需要对账。 */
export async function waitForWriteOperation<T>(
  operation: (signal: AbortSignal, assertActive: RequestGuard) => Promise<T>,
  parentSignal: AbortSignal,
  assertActive: () => void,
  dispatch = new WriteDispatch()
): Promise<T> {
  const deadline = new AbortController();
  const remaining = operationTimeRemaining(WRITE_TIMEOUT_MS);
  const expire = (): void => {
    deadline.abort(requestTimeout(new WriteTimeoutError("写请求等待超时")));
  };
  const timer = setTimeout(expire, WRITE_TIMEOUT_MS);
  const signal = AbortSignal.any([parentSignal, deadline.signal]);
  const assertWriteActive = (): void => {
    assertActive();
    if (remaining() <= 0) expire();
    signal.throwIfAborted();
  };
  try {
    return await waitForOperation(
      Promise.resolve().then(() => {
        assertWriteActive();
        return operation(signal, dispatch.guard(assertWriteActive));
      }),
      signal
    );
  } finally {
    clearTimeout(timer);
  }
}

/** 只有该命令业务事务内的确定失败能结算旧身份。前置拒绝只说明本次没有写入。 */
export function classifyIdempotentWriteFailure(
  error: unknown,
  wasPending: boolean,
  finalCodes: readonly ErrorCode[],
  dispatch: WriteDispatch
): "settled" | "rejected" | "unknown" {
  if (!dispatch.mayHaveWritten) return wasPending ? "unknown" : "rejected";
  if (error instanceof ApiError) {
    if (error.httpStatus === ERROR_HTTP_STATUS[error.errorCode] && finalCodes.includes(error.errorCode))
      return "settled";
    if (!wasPending && error.httpStatus < 500 && error.errorCode !== "request.idempotency_in_progress")
      return "rejected";
  }
  if (!wasPending && error instanceof ApiClientContractError && !RESPONSE_FAILURES.has(error.reason))
    return "rejected";
  return "unknown";
}

/** JSON 输入已由 shared schema 校验；迭代比较避免历史深层 metadata 耗尽调用栈。 */
export function equalOperationJson(left: unknown, right: unknown): boolean {
  const pending: [unknown, unknown][] = [[left, right]];
  while (pending.length > 0) {
    const pair = pending.pop();
    if (pair === undefined) break;
    const [a, b] = pair;
    if (a === b) continue;
    if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) return false;
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) pending.push([a[i], b[i]]);
      continue;
    }
    const aKeys = Object.keys(a).sort();
    const bKeys = Object.keys(b).sort();
    if (aKeys.length !== bKeys.length) return false;
    for (let i = 0; i < aKeys.length; i += 1) {
      const key = aKeys[i];
      if (key === undefined || key !== bKeys[i]) return false;
      pending.push([Reflect.get(a, key), Reflect.get(b, key)]);
    }
  }
  return true;
}

/** 调用方先取得独立 JSON 快照；只冻结快照，不改写共享缓存中的对象。 */
export function freezeOperationJson(value: unknown): void {
  const pending: unknown[] = [value];
  const seen = new WeakSet<object>();
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item !== "object" || item === null || seen.has(item)) continue;
    seen.add(item);
    for (const child of Object.values(item)) pending.push(child);
    Object.freeze(item);
  }
}

/** 取消必须使 owner 立即结算，同时仍接收底层 promise 的迟到拒绝。 */
export function waitForOperation<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = (): void => {
      signal.removeEventListener("abort", cancel);
      reject(
        signal.reason instanceof Error ? signal.reason : new DOMException("操作已停止等待", "AbortError")
      );
    };
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", cancel);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", cancel);
        reject(error instanceof Error ? error : new Error("操作失败", { cause: error }));
      }
    );
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
}
