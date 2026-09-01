/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验 Auth next 与未认证回跳路径，拒绝所有可越出当前 origin 的输入。
 */

const DEFAULT_AUTH_DESTINATION = "/projects";
const INTERNAL_ORIGIN = "https://narrative-maestro.invalid";
const MAX_NEXT_LENGTH = 2_048;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

export function resolveAuthNextPath(input: string | null | undefined): string {
  if (
    input === null ||
    input === undefined ||
    input.length === 0 ||
    input.length > MAX_NEXT_LENGTH ||
    input !== input.trim() ||
    !input.startsWith("/") ||
    input.startsWith("//") ||
    input.includes("\\") ||
    input.includes("#") ||
    CONTROL_CHARACTER.test(input)
  ) {
    return DEFAULT_AUTH_DESTINATION;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(input);
  } catch {
    return DEFAULT_AUTH_DESTINATION;
  }
  if (decoded.startsWith("//") || decoded.includes("\\") || CONTROL_CHARACTER.test(decoded)) {
    return DEFAULT_AUTH_DESTINATION;
  }

  try {
    const url = new URL(input, INTERNAL_ORIGIN);
    if (
      url.origin !== INTERNAL_ORIGIN ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      !url.pathname.startsWith("/")
    ) {
      return DEFAULT_AUTH_DESTINATION;
    }
    return `${url.pathname}${url.search}`;
  } catch {
    return DEFAULT_AUTH_DESTINATION;
  }
}

export function createLoginRedirect(currentPath: string): string {
  const safePath = resolveAuthNextPath(currentPath);
  return `/login?next=${encodeURIComponent(safePath)}`;
}
