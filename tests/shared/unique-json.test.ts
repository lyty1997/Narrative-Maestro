/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用不同成员顺序、转义和嵌套组合验证协议解析前的重复键拒绝。
 */
import { expect, it } from "vitest";
import { parseUniqueJson } from "@narrative-maestro/shared";

it("重复成员按解码后的对象内键名判断，文档处理顺序和原文标点不影响结果", () => {
  for (const key of ["", "usage", "0", "__proto__", "toJSON", '":\\', "\n", "雪", "🌊"]) {
    const literal = JSON.stringify(key);
    const escaped =
      '"' +
      key
        .split("")
        .map((c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))
        .join("") +
      '"';
    const a = literal + ":" + JSON.stringify([key, { [key]: '\\":' }]);
    const b = escaped + ':{"k":1}';
    const valid = "[{" + a + "},{" + b + "}]";
    const duplicates = [a + "," + b, b + "," + a, a + "," + a].map((s) => '[{"nested":{' + s + "}}]");
    for (const input of [valid, ...duplicates, valid, ...duplicates.reverse()]) {
      if (input === valid) expect(parseUniqueJson(input)).toEqual(JSON.parse(valid));
      else expect(() => parseUniqueJson(input)).toThrow("重复");
    }
  }
});

it("深层扩展字段不依赖调用栈且仍检查叶子", () => {
  const wrap = (leaf: string) => "[".repeat(12000) + leaf + "]".repeat(12000);
  expect(Array.isArray(parseUniqueJson(wrap('{"x":0}')))).toBe(true);
  expect(() => parseUniqueJson(wrap('{"x":0,"x":1}'))).toThrow("重复");
});
