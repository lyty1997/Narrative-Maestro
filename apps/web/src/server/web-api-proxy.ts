/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验并解析 Next.js 同源 API rewrite 的 server-only 上游 origin。
 */

const DEFAULT_DEVELOPMENT_PROXY_TARGET = "http://127.0.0.1:3002";
const HTTP_ORIGIN_LITERAL_PATTERN = /^https?:\/\/[^/?#]+\/?$/iu;

export interface WebApiProxyTargetOptions {
  readonly explicitTarget: string | undefined;
  readonly allowDevelopmentDefault: boolean;
}

export class WebRuntimeConfigError extends Error {
  override readonly name = "WebRuntimeConfigError";
}

/**
 * 显式 target 一律严格校验；dev/test 可使用本地缺省值，production 缺省则交给前置 Caddy 分流。
 * 返回规范化 origin，确保 rewrite destination 不会夹带凭据、query、fragment 或路径前缀。
 */
export function resolveWebApiProxyTarget(options: WebApiProxyTargetOptions): string | null {
  const defaultTarget = options.allowDevelopmentDefault ? DEFAULT_DEVELOPMENT_PROXY_TARGET : null;
  const rawTarget = options.explicitTarget ?? defaultTarget;

  if (rawTarget === null) {
    return null;
  }
  if (
    rawTarget.length === 0 ||
    rawTarget.trim() !== rawTarget ||
    !HTTP_ORIGIN_LITERAL_PATTERN.test(rawTarget)
  ) {
    throw new WebRuntimeConfigError("WEB_API_PROXY_TARGET 必须是无首尾空白的 HTTP(S) origin");
  }

  let target: URL;
  try {
    target = new URL(rawTarget);
  } catch {
    throw new WebRuntimeConfigError("WEB_API_PROXY_TARGET 必须是合法的绝对 URL");
  }

  const validProtocol = target.protocol === "http:" || target.protocol === "https:";
  const hasOnlyOrigin =
    target.username.length === 0 &&
    target.password.length === 0 &&
    target.pathname === "/" &&
    target.search.length === 0 &&
    target.hash.length === 0;
  if (!validProtocol || !hasOnlyOrigin || target.origin === "null") {
    throw new WebRuntimeConfigError(
      "WEB_API_PROXY_TARGET 只允许无凭据、query、fragment、子路径的 HTTP(S) origin"
    );
  }

  return target.origin;
}
