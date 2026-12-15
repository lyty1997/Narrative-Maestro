/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：让丢弃操作跟随本页唯一编辑期，换页时隔离旧回调。
 */

"use client";

import * as React from "react";
import { DiscardController, type DiscardState } from "./discard.ts";
import { sendDiscard } from "./discard-api.ts";
import type { DraftSync } from "./draft-sync.ts";

export interface BoundDiscard {
  readonly controller: DiscardController;
  readonly state: DiscardState;
}

export function useDiscard(sync: DraftSync, send: typeof sendDiscard = sendDiscard): BoundDiscard | null {
  const [binding, set] = React.useState<(BoundDiscard & { readonly sync: DraftSync }) | null>(null);
  React.useLayoutEffect(() => {
    const controller = new DiscardController(
      sync,
      (state) => {
        set({ sync, controller, state });
      },
      send
    );
    set({ sync, controller, state: controller.state });
    return () => {
      controller.dispose();
    };
  }, [sync, send]);
  return binding?.sync === sync ? binding : null;
}
