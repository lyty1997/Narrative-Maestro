/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按当前材料与输入代次隔离作者撤销操作，组合输入只产生一个历史步骤。
 */

"use client";
import * as React from "react";
import { initialHistory, moveHistory, shortcut, type Direction, type History } from "./edit-history.ts";
import styles from "./edit-history.module.css";

interface Track<T> {
  readonly owner: object | null;
  readonly current: History<T>;
  readonly composition: History<T> | null;
}

function historyEvent(event: Event): Direction | null {
  if (!("inputType" in event)) return null;
  return event.inputType === "historyUndo" ? "undo" : event.inputType === "historyRedo" ? "redo" : null;
}

export function useEditHistory<T>(
  owner: object | null,
  value: T,
  editable: boolean,
  write: (next: T) => T | undefined,
  reverse: (before: T, after: T) => (current: T) => T,
  equal: (a: T, b: T) => boolean = Object.is
) {
  const start = (): Track<T> => ({ owner, current: initialHistory(value), composition: null });
  const [track, setTrack] = React.useState(start);
  // 只有本组件主动交付并已被接收的快照能接续。外部重载、换稿或拒绝输入都从头开始。
  if (track.owner !== owner || track.current.value !== value) setTrack(start());
  const { current, composition } = track;
  const active = editable && !composition;
  function record(next: T): void {
    if (!editable || equal(next, value)) return;
    const accepted = write(next);
    if (accepted === undefined) return;
    const base = composition ?? current;
    const updated = equal(base.value, accepted)
      ? { ...base, value: accepted }
      : moveHistory(base, accepted, reverse, "edit");
    setTrack({ ...track, current: updated });
  }
  function move(direction: Direction): void {
    const step = current[direction].at(-1);
    if (!active || !step) return;
    const accepted = write(step(value));
    if (accepted !== undefined)
      setTrack({ ...track, current: moveHistory(current, accepted, reverse, direction) });
  }
  const bind = {
    ref(element: HTMLElement | null) {
      if (!element) return;
      function before(event: Event) {
        const action = historyEvent(event);
        if (!action || !event.cancelable) return;
        event.preventDefault();
        move(action);
      }
      element.addEventListener("beforeinput", before);
      return () => {
        element.removeEventListener("beforeinput", before);
      };
    },
    // 部分输入法或浏览器不派发可取消的 beforeinput，不让浏览器的旧内容成为一次普通编辑。
    onChangeCapture(event: React.SyntheticEvent<HTMLElement>) {
      const action = historyEvent(event.nativeEvent);
      if (!action) return;
      event.stopPropagation();
      move(action);
    },
    onCompositionStart() {
      if (editable && !composition) setTrack({ ...track, composition: current });
    },
    onCompositionEnd() {
      if (composition) setTrack({ ...track, composition: null });
    },
    onBlur() {
      if (composition) setTrack({ ...track, composition: null });
    },
    onKeyDown(event: React.KeyboardEvent<HTMLElement>) {
      const action = shortcut(event.nativeEvent);
      if (!action || composition || event.defaultPrevented) return;
      event.preventDefault();
      move(action);
    }
  };
  const controls = (
    <div className={styles["tools"]} role="group" aria-label="编辑历史">
      <button
        type="button"
        disabled={!active || !current.undo.length}
        aria-keyshortcuts="Control+Z Meta+Z"
        onMouseDown={(e) => {
          e.preventDefault();
        }}
        onClick={() => {
          move("undo");
        }}
      >
        <span aria-hidden="true">↶</span> 撤销
      </button>
      <button
        type="button"
        disabled={!active || !current.redo.length}
        aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y"
        onMouseDown={(e) => {
          e.preventDefault();
        }}
        onClick={() => {
          move("redo");
        }}
      >
        <span aria-hidden="true">↷</span> 重做
      </button>
    </div>
  );
  return { record, bind, controls };
}

function sameFields<T extends object>(left: T, right: T) {
  for (const field in left) if (left[field] !== right[field]) return false;
  return true;
}

export function useFormHistory<T extends object>(
  controller: {
    readonly setForm: (value: T) => void;
    readonly getSnapshot: () => { readonly kind: string; readonly form?: T };
  },
  form: T,
  editable: boolean
) {
  const history = useEditHistory(
    controller,
    form,
    editable,
    (next) => {
      const seen = controller.getSnapshot();
      if (seen.kind !== "editing" || seen.form !== form) return;
      controller.setForm(next);
      const result = controller.getSnapshot();
      return result.kind === "editing" && result.form !== undefined && sameFields(result.form, next)
        ? result.form
        : undefined;
    },
    (before) => () => before,
    sameFields
  );
  return {
    ...history,
    update: (patch: Partial<T>) => {
      history.record({ ...form, ...patch });
    }
  };
}
