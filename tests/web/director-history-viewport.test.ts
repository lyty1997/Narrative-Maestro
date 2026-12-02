// @vitest-environment jsdom

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证前插历史页后部分可见消息的像素位置，以及切换项目时的滚动隔离。
 */

import { cleanup, render } from "@testing-library/react";
import { createElement, type ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";

import { DirectorHistoryViewport } from "../../apps/web/src/features/director/history-viewport.tsx";

type Row = readonly [id: string, height: number];
function list(projectId: string, rows: readonly Row[]): ReactElement {
  return createElement(
    DirectorHistoryViewport,
    { projectId, firstMessageId: rows[0]?.[0], lastMessageId: rows.at(-1)?.[0] },
    rows.map(([id, height]) => createElement("div", { key: id, "data-message-id": id, style: { height } }))
  );
}

afterEach(cleanup);

it("保留提交时可见行和像素偏移，同时追加新消息也不会多补偿", () => {
  const rows: Row[] = [
    ["a", 40],
    ["b", 30],
    ["c", 100]
  ];
  const view = render(list("p", rows));
  const viewport = view.container.querySelector("div");
  if (!viewport) throw new Error("滚动容器缺失");
  Object.defineProperty(viewport, "clientHeight", { value: 70 });
  Object.defineProperty(viewport, "scrollHeight", {
    get: () =>
      [...viewport.children].reduce(
        (total, row) => total + Number.parseInt((row as HTMLElement).style.height),
        0
      )
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === viewport) return new DOMRect(0, 100, 200, 70);
    let top = 100 - viewport.scrollTop;
    for (const row of viewport.children) {
      if (!(row instanceof HTMLElement)) throw new Error("消息行缺失");
      const height = Number.parseInt(row.style.height);
      if (row === this) return new DOMRect(0, top, 200, height);
      top += height;
    }
    throw new Error("读取了容器外的消息行");
  });
  viewport.scrollTop = 50;
  const anchor = viewport.querySelector('[data-message-id="b"]');
  expect(anchor?.getBoundingClientRect().top).toBe(90);
  view.rerender(list("p", [["older", 35], ...rows, ["new", 120]]));
  expect(viewport.scrollTop).toBe(85);
  expect(anchor?.getBoundingClientRect().top).toBe(90);
  view.rerender(list("p", [["older", 35], ...rows, ["new", 120], ["newer", 50]]));
  expect(viewport.scrollTop).toBe(85);
});

it("首屏到达和停在底部时的新消息会到达末尾，阅读较早内容时不抢滚动位置", () => {
  const view = render(list("p", []));
  const viewport = view.container.querySelector("div");
  if (!viewport) throw new Error("滚动容器缺失");
  Object.defineProperty(viewport, "clientHeight", { value: 50 });
  Object.defineProperty(viewport, "scrollHeight", { get: () => viewport.children.length * 50 });
  view.rerender(
    list("p", [
      ["a", 50],
      ["b", 50]
    ])
  );
  expect(viewport.scrollTop).toBe(100);
  viewport.scrollTop = 50;
  view.rerender(
    list("p", [
      ["a", 50],
      ["b", 50],
      ["c", 50]
    ])
  );
  expect(viewport.scrollTop).toBe(150);
  viewport.scrollTop = 0;
  view.rerender(
    list("p", [
      ["a", 50],
      ["b", 50],
      ["c", 50],
      ["d", 50]
    ])
  );
  expect(viewport.scrollTop).toBe(0);
});

it("切换项目时，即使测试行 ID 重合，新容器也不继承旧锚点", () => {
  const view = render(list("a", [["shared", 30]]));
  const old = view.container.querySelector("div");
  if (!old) throw new Error("滚动容器缺失");
  old.scrollTop = 12;
  view.rerender(
    list("b", [
      ["older", 40],
      ["shared", 30]
    ])
  );
  expect(view.container.firstElementChild).not.toBe(old);
  expect(view.container.firstElementChild?.scrollTop).toBe(0);
});
