"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供通用页面状态组件共享的可访问布局、显式动作区与视觉框架。
 */

import * as React from "react";

import type { AppStateAction } from "./app-state-model.ts";
import styles from "./app-state.module.css";

export type AppStateFrameTone = "neutral" | "info" | "warning" | "danger";

interface AppStateFrameProps {
  readonly eyebrow: string;
  readonly title: string;
  readonly description: string;
  readonly tone: AppStateFrameTone;
  readonly role: "status" | "alert";
  readonly actions: readonly AppStateAction[];
  readonly children?: React.ReactNode;
}

export function AppStateActions({
  actions
}: Readonly<{ actions: readonly AppStateAction[] }>): React.ReactNode {
  if (actions.length === 0) return null;
  return (
    <div className={styles["actions"]}>
      {actions.map((action) => (
        <button
          className={styles["action"]}
          data-intent={action.intent}
          key={action.id}
          onClick={action.onSelect}
          type="button"
        >
          {action.label}
        </button>
      ))}
    </div>
  );
}

export function AppStateFrame({
  eyebrow,
  title,
  description,
  tone,
  role,
  actions,
  children
}: Readonly<AppStateFrameProps>): React.ReactNode {
  const titleId = React.useId();
  const descriptionId = React.useId();
  return (
    <section
      aria-describedby={descriptionId}
      aria-labelledby={titleId}
      className={styles["state"]}
      data-tone={tone}
      role={role}
    >
      <div aria-hidden="true" className={styles["marker"]} />
      <div className={styles["body"]}>
        <p className={styles["eyebrow"]}>{eyebrow}</p>
        <h2 className={styles["title"]} id={titleId}>
          {title}
        </h2>
        <p className={styles["description"]} id={descriptionId}>
          {description}
        </p>
        {children}
        <AppStateActions actions={actions} />
      </div>
    </section>
  );
}
