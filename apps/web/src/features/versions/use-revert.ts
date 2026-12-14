/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在工作台保有回退操作与写后实际选区，收起历史或切换审核状态不丢失回执。
 */

"use client";
import { useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import type { ChapterDetailSlotProps } from "../chapters/chapter-detail.tsx";
import { useChapterWriting } from "../chapters/writing-context.tsx";
import { readCurrentChapterDetail } from "../chapters/use-chapter-detail.ts";
import { RevertController, type RevertState } from "./revert.ts";
import { revertAllowed } from "./revert-authority.ts";
import type { VersionSelection } from "./version-panel.tsx";

interface BoundRevert {
  readonly controller: RevertController;
  readonly state: RevertState;
  readonly selection: VersionSelection | undefined;
}

export function useRevert(
  slot: ChapterDetailSlotProps
): (BoundRevert & { readonly eligible: boolean }) | null {
  const client = useQueryClient();
  const access = useChapterWriting();
  const pending = React.useSyncExternalStore(access.subscribe, access.sidebarPending, access.sidebarPending);
  const [binding, setBinding] = React.useState<(BoundRevert & { readonly access: typeof access }) | null>(
    null
  );
  React.useLayoutEffect(() => {
    let selection: VersionSelection | undefined;
    const controller = new RevertController(client, access.route, access.acquire, (state) => {
      if (state.kind === "succeeded") {
        const { operation, current } = state.result;
        selection = { key: operation.identity.traceId, from: operation.previous, to: current };
      }
      setBinding({ access, controller, state, selection });
    });
    setBinding({ access, controller, state: controller.state, selection });
    return () => {
      controller.dispose();
    };
  }, [client, access]);
  if (binding?.access !== access) return null;
  const eligible =
    !pending &&
    slot.interactive &&
    revertAllowed(slot.chapter) &&
    readCurrentChapterDetail(client, access.route, false, "command") === slot.chapter;
  return { ...binding, eligible };
}
