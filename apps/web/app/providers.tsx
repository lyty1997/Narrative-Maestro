"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为 App Router 子树挂载可按 session generation 轮换并强制 remount 的 QueryClientProvider。
 */

import { QueryClientProvider } from "@tanstack/react-query";
import * as React from "react";
import { createContext, useContext, useState, useSyncExternalStore } from "react";

import {
  createSessionQueryClientOwner,
  type SessionQueryClientOwner
} from "../src/api/session-query-client.ts";
import { AuthSessionProvider } from "../src/features/auth/provider.tsx";

const SessionQueryClientOwnerContext = createContext<SessionQueryClientOwner | undefined>(undefined);

export function useSessionQueryClientOwner(): SessionQueryClientOwner {
  const owner = useContext(SessionQueryClientOwnerContext);
  if (owner === undefined) {
    throw new Error("useSessionQueryClientOwner 必须在 AppProviders 内调用");
  }
  return owner;
}

export function SessionQueryClientProvider({
  children,
  owner
}: Readonly<{ children: React.ReactNode; owner: SessionQueryClientOwner }>): React.ReactElement {
  const snapshot = useSyncExternalStore(owner.subscribe, owner.getSnapshot, owner.getSnapshot);
  return (
    <QueryClientProvider key={snapshot.generation} client={snapshot.client}>
      {children}
    </QueryClientProvider>
  );
}

export function AppProviders({ children }: Readonly<{ children: React.ReactNode }>): React.ReactElement {
  // owner 随本次 App tree 创建；SSR request 与 browser realm 都不会共享模块级 QueryClient singleton。
  const [owner] = useState(createSessionQueryClientOwner);
  return (
    <SessionQueryClientOwnerContext.Provider value={owner}>
      <AuthSessionProvider queryClientOwner={owner}>
        <SessionQueryClientProvider owner={owner}>{children}</SessionQueryClientProvider>
      </AuthSessionProvider>
    </SessionQueryClientOwnerContext.Provider>
  );
}
