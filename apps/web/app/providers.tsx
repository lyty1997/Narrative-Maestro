"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在浏览器边界为 App Router 子树挂载每个 realm 独立的 QueryClientProvider。
 */

import { QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";

import { createAppQueryClient } from "../src/api/query-policy.ts";

export function AppProviders({ children }: Readonly<{ children: React.ReactNode }>): React.ReactElement {
  // lazy initializer 避免 render 时反复创建 cache，也不把模块级 singleton 泄漏到不同 SSR 请求。
  const [queryClient] = useState(createAppQueryClient);
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}
