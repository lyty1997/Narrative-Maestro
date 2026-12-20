/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以完整原文作对照验证连续撤销、重做与长稿单处编辑。
 */

import { expect, it } from "vitest";
import {
  initialHistory,
  moveHistory,
  reverseText,
  shortcut
} from "../../apps/web/src/features/workspace/edit-history.ts";

it("任意两端重复、代理对共享半边、空白行或组合字符，撤销后与原文逐字节一致", () => {
  const fragments = [
    "",
    "门",
    "门门",
    "🔑",
    "🔒",
    "𠮷",
    "a\u0301",
    "á",
    "\r\n",
    "\n",
    "\r",
    "  ",
    "雨停了。雨停了。"
  ];
  for (const from of fragments)
    for (const to of fragments) {
      for (const [before, after] of [
        [from, to],
        ["门" + from + "🔑", "门" + to + "🔑"],
        [from + to, to + from]
      ] as const) {
        expect(reverseText(before, after)(after)).toBe(before);
      }
    }
});

it("50 万码点长稿逐次变更末字，所有操作再走一遍，保留尾空格和原始换行", () => {
  const prefix = "🔑".repeat(499995);
  const drafts = ["雪  \r\n", "雨  \r\n", "雨\r\n", "", "雨\n", "雨\n\n", "  "].map((s) => prefix + s);
  expect(Array.from(drafts[0] ?? "").length).toBe(500_000);
  let history = initialHistory(drafts[0] ?? "");
  for (const next of drafts.slice(1)) history = moveHistory(history, next, reverseText, "edit");
  for (const [direction, values] of [
    ["undo", drafts.slice(0, -1).reverse()],
    ["redo", drafts.slice(1)]
  ] as const) {
    for (const expected of values) {
      const replay = history[direction].at(-1);
      if (!replay) throw new Error("缺少应有的撤销或重做");
      history = moveHistory(history, replay(history.value), reverseText, direction);
      expect(history.value === expected).toBe(true);
    }
    expect(history[direction]).toHaveLength(0);
  }
});

it("不接管输入法、普通输入和系统组合键", () => {
  const ctrl = {
    key: "z",
    ctrlKey: true,
    shiftKey: false,
    metaKey: false,
    isComposing: false,
    altKey: false
  };
  for (const change of [
    { isComposing: true },
    { altKey: true },
    { key: "x" },
    { ctrlKey: false },
    { key: "y", shiftKey: true }
  ])
    expect(shortcut({ ...ctrl, ...change })).toBeNull();
});
