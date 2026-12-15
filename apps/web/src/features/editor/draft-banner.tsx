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
  children
}: React.PropsWithChildren<{ readonly updated: string | null }>): React.ReactElement {
  return (
    <div className={styles["draft"]}>
      <p>
        <strong>有未发布的云端草稿</strong>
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
    <p className={styles["hint"]}>
      本机副本是明文，仅在应用内按账号隔离。能访问此设备存储的人也可能读取正文。
    </p>
  );
}
