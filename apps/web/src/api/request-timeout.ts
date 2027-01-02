/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：保留业务异常类型，在合成取消信号时区分限时请求与调用方主动取消。
 */
const deadlines = new WeakSet<Error>();

export function requestTimeout<T extends Error>(reason: T): T {
  deadlines.add(reason);
  return reason;
}

export function isRequestTimeout(reason: unknown): boolean {
  return (
    (reason instanceof DOMException && reason.name === "TimeoutError") ||
    (reason instanceof Error && deadlines.has(reason))
  );
}
