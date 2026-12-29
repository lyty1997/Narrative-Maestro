/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在校验设备、MCP 和模型响应前拒绝 JSON 对象中的重复成员。
 */

function members(raw: string): number {
  let count = 0,
    quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quoted && c === "\\") i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && c === ":") count++;
  }
  return count;
}

// 语法通过后，每个字符串外的冒号都对应一个成员。解析只可能合并同名键，
// 不会增加成员。必须在 schema 裁剪 / 转换前比较，转义等价的键也只算一个。
export function parseUniqueJson(raw: string): unknown {
  const parsed: unknown = JSON.parse(raw);
  let remaining = members(raw);
  // 迭代检查解析树，避免为每帧重新编码整串，深层扩展字段也不消耗递归栈。
  const stack: unknown[] = [parsed];
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || typeof value !== "object") continue;
    const children: readonly unknown[] = Object.values(value);
    if (!Array.isArray(value)) remaining -= children.length;
    for (const child of children) if (child !== null && typeof child === "object") stack.push(child);
  }
  if (remaining !== 0) throw new Error("含有重复字段");
  return parsed;
}
