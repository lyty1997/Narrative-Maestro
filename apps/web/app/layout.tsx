/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 Web 应用根布局、页面元数据与全局样式入口。
 */

import type { Metadata } from "next";
import { AppProviders } from "./providers.tsx";
import "./styles.css";

export const metadata: Metadata = {
  title: "Narrative Maestro",
  description: "AI-assisted long-form fiction workspace"
};

export default function RootLayout({
  children
}: Readonly<{
  children: React.ReactNode;
}>): React.ReactElement {
  return (
    <html lang="zh-CN">
      <body>
        <AppProviders>{children}</AppProviders>
      </body>
    </html>
  );
}
