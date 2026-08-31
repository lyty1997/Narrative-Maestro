"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在运行时校验页面状态判别联合，并分派到对应的保守通用组件。
 */

import * as React from "react";

import { AppEmptyState } from "./app-empty-state.tsx";
import { AppErrorState } from "./app-error-state.tsx";
import { AppLoadingState } from "./app-loading-state.tsx";
import {
  normalizeAppStateModel,
  type AppStateModel,
  type NormalizedAppStateModel
} from "./app-state-model.ts";

function assertNever(value: never): never {
  throw new Error(`未处理的页面状态：${String(value)}`);
}

export function AppState({ model }: Readonly<{ model: AppStateModel }>): React.ReactNode {
  const normalized: NormalizedAppStateModel = normalizeAppStateModel(model);
  switch (normalized.kind) {
    case "loading":
      return <AppLoadingState model={normalized} />;
    case "empty":
      return <AppEmptyState model={normalized} />;
    case "error":
    case "unauthorized":
    case "not_found":
      return <AppErrorState model={normalized} />;
    default:
      return assertNever(normalized);
  }
}
