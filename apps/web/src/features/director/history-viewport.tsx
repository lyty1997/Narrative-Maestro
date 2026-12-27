"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在历史列表前插旧消息时保留首个可见消息相对滚动容器的位置。
 */

import * as React from "react";

interface Props {
  readonly projectId: string;
  readonly firstMessageId: string | undefined;
  readonly lastMessageId?: string | undefined;
  readonly label?: string;
  readonly className?: string;
  readonly children?: React.ReactNode;
}

type Anchor =
  { readonly kind: "row"; readonly id: string; readonly offset: number } | { readonly kind: "bottom" } | null;

/** 调用方用 className 约束滚动高度，每个消息行用 data-message-id 标识权威 ID。 */
export class DirectorHistoryViewport extends React.Component<Props, unknown, Anchor> {
  readonly #viewport = React.createRef<HTMLDivElement>();

  override componentDidMount(): void {
    const viewport = this.#viewport.current;
    if (viewport && this.props.firstMessageId !== undefined) viewport.scrollTop = viewport.scrollHeight;
  }

  override getSnapshotBeforeUpdate(previous: Props): Anchor {
    const viewport = this.#viewport.current;
    if (!viewport || previous.projectId !== this.props.projectId) return null;

    const atBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 24;
    if (previous.firstMessageId === undefined && this.props.firstMessageId !== undefined)
      return { kind: "bottom" };
    if (previous.firstMessageId === this.props.firstMessageId) {
      return previous.lastMessageId !== this.props.lastMessageId && atBottom ? { kind: "bottom" } : null;
    }

    // 在 DOM 提交前测量，包含网络等待期间用户主动滚动的距离。
    const top = viewport.getBoundingClientRect().top + viewport.clientTop;
    for (const row of viewport.querySelectorAll<HTMLElement>("[data-message-id]")) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > top && rect.top < top + viewport.clientHeight) {
        const id = row.dataset["messageId"];
        if (id !== undefined) return { kind: "row", id, offset: rect.top - top };
      }
    }
    return null;
  }

  override componentDidUpdate(_previous: Props, _state: unknown, anchor: Anchor): void {
    const viewport = this.#viewport.current;
    if (!viewport || !anchor) return;
    if (anchor.kind === "bottom") {
      viewport.scrollTop = viewport.scrollHeight;
      return;
    }
    for (const row of viewport.querySelectorAll<HTMLElement>("[data-message-id]")) {
      if (row.dataset["messageId"] === anchor.id) {
        const top = viewport.getBoundingClientRect().top + viewport.clientTop;
        // 浏览器原生 scroll anchoring 可能已补偿，只校正剩余位移。
        viewport.scrollTop += row.getBoundingClientRect().top - top - anchor.offset;
        return;
      }
    }
  }

  override render(): React.ReactNode {
    return (
      <div
        key={this.props.projectId}
        ref={this.#viewport}
        role="region"
        aria-label={this.props.label ?? "对话记录滚动区"}
        tabIndex={0}
        className={this.props.className}
        style={{ overflowY: "auto" }}
      >
        {this.props.children}
      </div>
    );
  }
}
