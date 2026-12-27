/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：标出未发布稿来源、云端更新时间与本机存储边界。
 */

"use client";
import * as React from "react";
import { SessionDate } from "../auth/session-date.tsx";
import styles from "./editor.module.css";

export function DraftBanner({
  updated,
  readOnly = false,
  children
}: React.PropsWithChildren<{
  readonly updated: string | null;
  readonly readOnly?: boolean;
}>): React.ReactElement {
  return (
    <div className={styles["draft"]}>
      <p>
        <strong>{readOnly ? "这章有已保存的草稿" : "这章有草稿，可以继续写"}</strong>
        {updated ? (
          <span>
            {" "}
            · 最后修改于 <SessionDate instant={updated} withTime />
          </span>
        ) : null}
      </p>
      {children}
    </div>
  );
}

export function LocalPrivacy(): React.ReactElement {
  return (
    <details className={styles["hint"]}>
      <summary>本机备份说明</summary>
      <p>备份保存在这台设备的浏览器里。工作台按账号分开显示，设备上的备份未加密。</p>
    </details>
  );
}
