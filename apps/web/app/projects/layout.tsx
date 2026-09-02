/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为 Projects 子树提供只认 auth/me settled session 的统一 AuthGate。
 */

import * as React from "react";

import { AuthGate } from "../../src/features/auth/components.tsx";

export default function ProjectsLayout({
  children
}: Readonly<{ children: React.ReactNode }>): React.ReactElement {
  return <AuthGate>{children}</AuthGate>;
}
