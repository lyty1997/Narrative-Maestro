/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：复制所选文本并让反馈绑定原输入，避免异步回执替下一次选择报成功。
 */

"use client";

import * as React from "react";
import styles from "./versions.module.css";

export function CopyText({
  text,
  label,
  success = "已复制"
}: Readonly<{ text: string; label: string; success?: string }>): React.ReactElement {
  const attempt = React.useRef(0);
  const [message, setMessage] = React.useState("");
  React.useLayoutEffect(() => {
    setMessage("");
    return () => {
      attempt.current++;
    };
  }, [text, label, success]);
  async function copy(): Promise<void> {
    const current = ++attempt.current;
    setMessage("");
    try {
      await navigator.clipboard.writeText(text);
      if (attempt.current === current) setMessage(success);
    } catch {
      if (attempt.current === current) setMessage("无法复制，请检查浏览器的剪贴板权限。");
    }
  }
  return (
    <span className={styles["actions"]}>
      <button
        type="button"
        onClick={() => {
          void copy();
        }}
      >
        {label}
      </button>
      <span role="status">{message}</span>
    </span>
  );
}
