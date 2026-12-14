/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在组件测试内模拟模态打开与关闭，焦点隔离和键盘另由浏览器验证。
 */

import { beforeEach, afterEach } from "vitest";

export function setupEditorDialogs(): void {
  const prototype = HTMLDialogElement.prototype;
  for (const method of ["showModal", "close"] as const) {
    const saved = Object.getOwnPropertyDescriptor(prototype, method);
    beforeEach(() => {
      Object.defineProperty(prototype, method, {
        configurable: true,
        value(this: HTMLDialogElement): void {
          this.open = method === "showModal";
        }
      });
    });
    afterEach(() => {
      if (saved === undefined) Reflect.deleteProperty(prototype, method);
      else Object.defineProperty(prototype, method, saved);
    });
  }
}
