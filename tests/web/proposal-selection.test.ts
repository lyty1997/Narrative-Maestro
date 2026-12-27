/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以重复句、换行和扩展平面文字验证精确选区，并对照真实合并边界。
 */

import { expect, it } from "vitest";
import {
  readRange,
  visibleText,
  spliceSelection,
  whole
} from "../../apps/web/src/features/editor/proposal-selection.ts";
const r = (start: number, end: number) => ({ start, end });
it("原始 CRLF 占两个码点，钥匙占一个，浏览器的偏移不能直接使用", () => {
  const text = "甲\r\n门🔑后\r雨停了。雨停了。";
  const select = (start: number, end: number, value = visibleText(text)) =>
    readRange(text, { value, selectionStart: start, selectionEnd: end });
  expect(select(3, 5)).toEqual(r(4, 5));
  expect(select(2, 2)).toEqual(r(3, 3));
  expect(select(1, 2)).toEqual(r(1, 3));
  expect(select(4, 5)).toBeNull();
  expect(select(2, 4)).toBeNull();
  expect(select(3, 5, "门🔑后")).toBeNull();
  expect(select(11, 15)).toEqual(r(11, 15));
  expect(select(15, 15)).toEqual(r(15, 15));
  expect(select(16, 16)).toBeNull();
  expect(whole(text)).toEqual(r(0, 15));
  expect(spliceSelection(text, "雪🦊影", r(1, 2), r(4, 5))).toBe("甲\r\n门🦊后\r雨停了。雨停了。");
  expect(spliceSelection(text, "走吧。", r(0, 3), r(11, 15))).toBe("甲\r\n门🔑后\r雨停了。走吧。");
});
it("空稿、整章、超长和越界均不截断", () => {
  const long = "🦊".repeat(500000);
  expect(spliceSelection("", "向前", r(0, 1), r(0, 0))).toBe("向");
  expect(spliceSelection(long, "短", r(0, 1), r(0, 0))).toBeNull();
  expect(spliceSelection(long, "短", r(0, 1), r(0, 1))?.length).toBe(999999);
  expect(spliceSelection("门", "短", r(0, 1), r(2, 2))).toBeNull();
  expect(spliceSelection("门", "短", r(0, 0), r(1, 1))).toBeNull();
});
