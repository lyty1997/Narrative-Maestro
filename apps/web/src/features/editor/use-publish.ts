/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将版本保存与重放资格限制在当前编辑期内。
 */

"use client";

import * as React from "react";
import { PublishController, type PublishState } from "./publish.ts";
import type { PublishPorts } from "./publish-authority.ts";
import type { DraftSync } from "./draft-sync.ts";

export interface BoundPublish {
  readonly controller: PublishController;
  readonly state: PublishState;
  readonly trigger: Element | null;
}

export function usePublish(sync: DraftSync, ports: PublishPorts): BoundPublish | null {
  const [binding, set] = React.useState<(BoundPublish & { readonly sync: DraftSync }) | null>(null);
  React.useLayoutEffect(() => {
    // 弹窗要等规则 GET 完成才挂载，浏览器可能已把焦点移出被禁用的触发按钮。
    let trigger: Element | null = null;
    const controller = new PublishController(
      sync,
      (state) => {
        if (state.kind === "preparing") trigger = document.activeElement;
        else if (state.kind !== "confirming") trigger = null;
        set({ sync, controller, state, trigger });
      },
      ports
    );
    set({ sync, controller, state: controller.state, trigger });
    return () => {
      controller.dispose();
    };
  }, [sync, ports]);
  return binding?.sync === sync ? binding : null;
}
