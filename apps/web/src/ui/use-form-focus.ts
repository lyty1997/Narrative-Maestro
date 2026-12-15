/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只在作者主动展开面板或打开表单后定位，避免刷新或恢复操作抢走焦点。
 */

"use client";

import { useLayoutEffect, useReducer, useRef } from "react";

export function scrollToPanel(panel: HTMLElement | null, block: ScrollLogicalPosition = "start"): void {
  if (panel && typeof panel.scrollIntoView === "function") panel.scrollIntoView({ block });
}

export function useFormFocus() {
  return usePanelFocus<HTMLElement>("form :is(input:not([type='hidden']), textarea):enabled");
}

export function usePanelFocus<T extends HTMLElement>(selector?: string) {
  const panel = useRef<T>(null);
  const [request, focus] = useReducer((previous: number) => previous + 1, 0);
  useLayoutEffect(() => {
    const node = panel.current;
    if (request === 0 || !node) return;
    const field = selector ? node.querySelector<HTMLElement>(selector) : null;
    (field ?? node).focus({ preventScroll: true });
    const rect = node.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > window.innerHeight) scrollToPanel(node);
  }, [request, selector]);
  return { panel, focus };
}
