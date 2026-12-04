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
  type Work =
    | { readonly kind: "value"; readonly value: unknown }
    | { readonly kind: "text"; readonly text: string }
    | { readonly kind: "leave"; readonly value: object };
  const pending: Work[] = [{ kind: "value", value }];
  const ancestors = new WeakSet<object>();
  const chunks: string[] = [];
  while (pending.length > 0) {
    const work = pending.pop();
    if (work === undefined) break;
    if (work.kind === "text") {
      chunks.push(work.text);
      continue;
    }
    if (work.kind === "leave") {
      ancestors.delete(work.value);
      continue;
    }
    const item = work.value;
    if (item === null) chunks.push("null");
    else if (typeof item === "string") chunks.push(JSON.stringify(item));
    else if (typeof item === "boolean") chunks.push(item ? "true" : "false");
    else if (typeof item === "number") chunks.push(Number.isFinite(item) ? JSON.stringify(item) : "null");
    else if (typeof item === "bigint") chunks.push(JSON.stringify(item.toString()));
    else if (typeof item === "object") {
      if (ancestors.has(item)) throw new TypeError("不能规范化循环 JSON");
      ancestors.add(item);
      pending.push({ kind: "leave", value: item });
      if (Array.isArray(item)) {
        pending.push({ kind: "text", text: "]" });
        for (let index = item.length - 1; index >= 0; index -= 1) {
          if (index < item.length - 1) pending.push({ kind: "text", text: "," });
          // 与原 Array.map/join 保持一致：稀疏位置为空，显式 undefined 规范化为 null。
          if (index in item) pending.push({ kind: "value", value: item[index] ?? null });
        }
        pending.push({ kind: "text", text: "[" });
      } else {
        const entries: [string, unknown][] = Object.entries(item);
        const sorted = entries
          .filter(([, entryValue]) => entryValue !== undefined)
          .toSorted(([leftKey], [rightKey]) => (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0));
        pending.push({ kind: "text", text: "}" });
        for (let index = sorted.length - 1; index >= 0; index -= 1) {
          const entry = sorted[index];
          if (entry === undefined) continue;
          if (index < sorted.length - 1) pending.push({ kind: "text", text: "," });
          pending.push({ kind: "value", value: entry[1] });
          pending.push({ kind: "text", text: `${JSON.stringify(entry[0])}:` });
        }
        pending.push({ kind: "text", text: "{" });
      }
    } else chunks.push("null");
  }
  return chunks.join("");
}

export function jsonValuesEqual(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}
