/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：维护单个登录 epoch 内的内存 CSRF token，并提供条件失效与显式 epoch 清理。
 */

let cachedToken: string | undefined;

/** token 只经 transport loader 进入内存，不读取 cookie、localStorage 或 IndexedDB。 */
export async function getOrLoadCsrfToken(loader: () => Promise<string>): Promise<string> {
  if (cachedToken !== undefined) {
    return cachedToken;
  }
  const token = await loader();
  cachedToken = token;
  return token;
}

/**
 * 只清理本次请求实际使用的旧 token，避免并发请求在另一条请求已刷新后误删新 token。
 */
export function invalidateCsrfToken(tokenUsed: string): void {
  if (cachedToken === tokenUsed) {
    cachedToken = undefined;
  }
}

/** 成功登录或 logout 后由 auth wrapper 调用，切断前后登录 epoch 的 token 继承。 */
export function resetCsrfTokenForSessionEpoch(): void {
  cachedToken = undefined;
}
