/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：渲染保持稳定尺寸的通用加载状态与无语义骨架占位。
 */

import * as React from "react";

import { AppErrorState } from "./app-error-state.tsx";
import {
  getSafeFallbackAppState,
  normalizeAppStateModel,
  type AppLoadingStateModel
} from "./app-state-model.ts";
import { AppStateFrame } from "./app-state-frame.tsx";
import styles from "./app-state.module.css";

export function AppLoadingState({ model }: Readonly<{ model: AppLoadingStateModel }>): React.ReactNode {
  const normalized = normalizeAppStateModel(model);
  if (normalized.kind !== "loading") return <AppErrorState model={getSafeFallbackAppState()} />;
  return (
    <div aria-busy="true">
      <AppStateFrame
        actions={[]}
        description={normalized.description}
        eyebrow="正在准备"
        role="status"
        title={normalized.title}
        tone="info"
      >
        <div aria-hidden="true" className={styles["skeleton"]}>
          {Array.from({ length: normalized.skeletonRows }, (_unused, index) => (
            <span key={index} />
          ))}
        </div>
      </AppStateFrame>
    </div>
  );
}
