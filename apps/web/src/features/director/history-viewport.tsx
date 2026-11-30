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
  readonly className?: string;
  readonly children?: React.ReactNode;
}

type Anchor = { readonly id: string; readonly offset: number } | null;

/** 调用方用 className 约束滚动高度，每个消息行用 data-message-id 标识权威 ID。 */
export class DirectorHistoryViewport extends React.Component<Props, unknown, Anchor> {
  readonly #viewport = React.createRef<HTMLDivElement>();

  override getSnapshotBeforeUpdate(previous: Props): Anchor {
    const viewport = this.#viewport.current;
    if (
      !viewport ||
      previous.projectId !== this.props.projectId ||
      previous.firstMessageId === this.props.firstMessageId
    )
      return null;

    // 在 DOM 提交前测量，包含网络等待期间用户主动滚动的距离。
    const top = viewport.getBoundingClientRect().top + viewport.clientTop;
    for (const row of viewport.querySelectorAll<HTMLElement>("[data-message-id]")) {
      const rect = row.getBoundingClientRect();
      if (rect.bottom > top && rect.top < top + viewport.clientHeight) {
        const id = row.dataset["messageId"];
        if (id !== undefined) return { id, offset: rect.top - top };
      }
    }
    return null;
  }

  override componentDidUpdate(_previous: Props, _state: unknown, anchor: Anchor): void {
    const viewport = this.#viewport.current;
    if (!viewport || !anchor) return;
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
        className={this.props.className}
        style={{ overflowY: "auto" }}
      >
        {this.props.children}
      </div>
    );
  }
}
