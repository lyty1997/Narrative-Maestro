/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：约束编辑器确认窗口的初始焦点、撤销和已失权的页面事件。
 */

"use client";

import * as React from "react";
import { presentApiError } from "../../api/errors.ts";
import { ErrorReferences } from "../../ui/app-error-state.tsx";
import styles from "./editor-dialog.module.css";

interface EditorDialogProps {
  readonly title: string;
  readonly cancelLabel: string;
  readonly trigger?: Element | null;
  readonly cancel: () => void;
  readonly active: () => boolean;
  readonly children: React.ReactNode;
  readonly action: React.ReactNode;
}

export function EditorDialog({
  title,
  cancelLabel,
  trigger,
  cancel,
  active,
  children,
  action
}: Readonly<EditorDialogProps>): React.ReactNode {
  const [retired, setRetired] = React.useState(false);
  const ref = React.useRef<HTMLDialogElement>(null);
  const back = React.useRef<HTMLButtonElement>(null);
  const heading = React.useId();
  const original = React.useRef<Element | null>(trigger ?? null);
  // 关闭要等调用方撤掉触发按钮的 disabled，才能按原键盘位置继续。
  React.useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = (original.current ??= document.activeElement);
    if (!dialog.open) dialog.showModal();
    back.current?.focus({ preventScroll: true });
    dialog.scrollTop = 0;
    return () => {
      if (dialog.open) dialog.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [retired]);
  if (retired) return null;
  const guard = (event: React.SyntheticEvent): void => {
    if (!active()) {
      event.preventDefault();
      event.stopPropagation();
      setRetired(true);
    }
  };
  return (
    <dialog
      role="dialog"
      aria-modal="true"
      aria-labelledby={heading}
      ref={ref}
      className={styles["dialog"]}
      onCopyCapture={guard}
      onCutCapture={guard}
      onDragStartCapture={guard}
      onClickCapture={guard}
      onCancel={(event) => {
        event.preventDefault();
        if (active()) cancel();
        else setRetired(true);
      }}
    >
      <h2 id={heading}>{title}</h2>
      <div className={styles["body"]} tabIndex={0} role="region" aria-label={title + "详情"}>
        {children}
      </div>
      <div className={styles["actions"]}>
        <button ref={back} type="button" onClick={cancel}>
          {cancelLabel}
        </button>
        {action}
      </div>
    </dialog>
  );
}

export function EditorCommandError({ error }: Readonly<{ error: unknown }>): React.ReactElement {
  const info = presentApiError(error);
  return (
    <div>
      {info.message}
      <ErrorReferences references={info.references} />
    </div>
  );
}
