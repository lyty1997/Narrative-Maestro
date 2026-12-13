"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：渲染通用错误、未认证与未找到状态，并保守展示已验证的错误关联编号。
 */

import * as React from "react";

import type { ErrorReferencePresentation } from "../api/errors.ts";
import {
  getSafeFallbackAppState,
  normalizeAppStateModel,
  type AppErrorStateModel,
  type AppNotFoundStateModel,
  type AppUnauthorizedStateModel,
  type NormalizedAppErrorStateModel
} from "./app-state-model.ts";
import { AppStateFrame } from "./app-state-frame.tsx";
import styles from "./app-state.module.css";

export type AppErrorLikeStateModel =
  AppErrorStateModel | NormalizedAppErrorStateModel | AppUnauthorizedStateModel | AppNotFoundStateModel;

function assertNever(value: never): never {
  throw new Error(`未处理的页面错误状态：${String(value)}`);
}

function normalizeErrorLikeState(
  model: unknown
): NormalizedAppErrorStateModel | AppUnauthorizedStateModel | AppNotFoundStateModel {
  const normalized = normalizeAppStateModel(model);
  switch (normalized.kind) {
    case "error":
    case "unauthorized":
    case "not_found":
      return normalized;
    case "loading":
    case "empty":
      return getSafeFallbackAppState();
    default:
      return assertNever(normalized);
  }
}

export function ErrorReferences({
  references
}: Readonly<{ references: readonly ErrorReferencePresentation[] }>): React.ReactNode {
  if (references.length === 0) return null;
  return (
    <dl className={styles["references"]}>
      {references.map((reference) => (
        <div key={reference.kind}>
          <dt>{reference.label}</dt>
          <dd>{reference.shortId}</dd>
        </div>
      ))}
    </dl>
  );
}

export function AppErrorState({ model }: Readonly<{ model: AppErrorLikeStateModel }>): React.ReactNode {
  const normalized = normalizeErrorLikeState(model);
  switch (normalized.kind) {
    case "error":
      return (
        <AppStateFrame
          actions={normalized.actions}
          description={normalized.presentation.message}
          eyebrow="请求未完成"
          role="alert"
          title={normalized.title}
          tone="danger"
        >
          <div className={styles["errorMeta"]}>
            <code>{normalized.presentation.errorCode}</code>
            <ErrorReferences references={normalized.presentation.references} />
          </div>
        </AppStateFrame>
      );
    case "unauthorized":
      return (
        <AppStateFrame
          actions={normalized.actions}
          description={normalized.description}
          eyebrow="需要登录"
          role="status"
          title={normalized.title}
          tone="warning"
        />
      );
    case "not_found":
      return (
        <AppStateFrame
          actions={normalized.actions}
          description={normalized.description}
          eyebrow="未找到内容"
          role="status"
          title={normalized.title}
          tone="neutral"
        />
      );
    default:
      return assertNever(normalized);
  }
}

export function AppUnauthorizedState({
  model
}: Readonly<{ model: AppUnauthorizedStateModel }>): React.ReactNode {
  return <AppErrorState model={model} />;
}

export function AppNotFoundState({ model }: Readonly<{ model: AppNotFoundStateModel }>): React.ReactNode {
  return <AppErrorState model={model} />;
}
