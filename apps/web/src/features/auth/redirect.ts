/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验 Auth next 与未认证回跳路径，拒绝所有可越出当前 origin 的输入。
 */

const DEFAULT_AUTH_DESTINATION = "/projects";
const INTERNAL_ORIGIN = "https://narrative-maestro.invalid";
const MAX_NEXT_LENGTH = 2_048;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;

// 原始输入、解码表示与 URL canonical pathname 必须共同满足同一不变量，不能只在规范化前做白名单。
function hasSafeInternalPathShape(value: string): boolean {
  return (
    value.startsWith("/") &&
    !value.startsWith("//") &&
    !value.includes("\\") &&
    !CONTROL_CHARACTER.test(value)
  );
}

export function resolveAuthNextPath(input: string | null | undefined): string {
  if (
    input === null ||
    input === undefined ||
    input.length === 0 ||
    input.length > MAX_NEXT_LENGTH ||
    input !== input.trim() ||
    !hasSafeInternalPathShape(input) ||
    input.includes("#")
  ) {
    return DEFAULT_AUTH_DESTINATION;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(input);
  } catch {
    return DEFAULT_AUTH_DESTINATION;
  }
  if (!hasSafeInternalPathShape(decoded)) {
    return DEFAULT_AUTH_DESTINATION;
  }

  try {
    const url = new URL(input, INTERNAL_ORIGIN);
    if (
      url.origin !== INTERNAL_ORIGIN ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      !hasSafeInternalPathShape(url.pathname)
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
