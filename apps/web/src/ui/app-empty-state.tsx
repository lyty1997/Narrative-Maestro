"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：渲染通用空状态，并且只暴露调用方明确提供的下一步动作。
 */

import * as React from "react";

import { AppErrorState } from "./app-error-state.tsx";
import {
  getSafeFallbackAppState,
  normalizeAppStateModel,
  type AppEmptyStateModel
} from "./app-state-model.ts";
import { AppStateFrame } from "./app-state-frame.tsx";

export function AppEmptyState({ model }: Readonly<{ model: AppEmptyStateModel }>): React.ReactNode {
  const normalized = normalizeAppStateModel(model);
  if (normalized.kind !== "empty") return <AppErrorState model={getSafeFallbackAppState()} />;
  return (
    <AppStateFrame
      actions={normalized.actions}
      description={normalized.description}
      eyebrow="暂无内容"
      role="status"
      title={normalized.title}
      tone="neutral"
    />
  );
}
