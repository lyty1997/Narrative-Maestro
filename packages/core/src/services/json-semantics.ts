/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：实现JSON 规范化与语义比较流程及其业务不变量。
 */

/**
 * JSON 规范化语义：对象 key 排序、数组保序，并沿用 JSON.stringify 的数值表示（因此 -0 与 0 等价）。
 * request_hash 与 JSONB PATCH 变化判断共用，避免应用层比较与 PostgreSQL jsonb 的实际写入语义漂移。
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());

  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  }

  if (typeof value === "object") {
    const entries: [string, unknown][] = Object.entries(value);
    const sorted = entries
      .filter(([, entryValue]) => entryValue !== undefined)
      .toSorted(([leftKey], [rightKey]) => (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0));
    return `{${sorted
      .map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`)
      .join(",")}}`;
  }

  return "null";
}

export function jsonValuesEqual(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}
