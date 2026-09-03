/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：保存工作台局部 UI 状态，并为 auth epoch 切换提供无服务端实体的重置入口。
 */

import { create } from "zustand";

import { WORKSPACE_MODULES, type WorkspaceModule } from "../features/workspace/routes.ts";

export const WORKSPACE_TABS = WORKSPACE_MODULES;
export type WorkspaceTab = WorkspaceModule;

export const WORKSPACE_DIALOGS = ["createProject", "conflict", "publish"] as const;
export type WorkspaceDialog = (typeof WORKSPACE_DIALOGS)[number];

export interface WorkspaceUiData {
  readonly selectedChapterId: string | null;
  readonly sidebarCollapsed: boolean;
  readonly openDialog: WorkspaceDialog | null;
  readonly lastViewedWorkspaceTab: WorkspaceTab | null;
}

interface WorkspaceUiActions {
  readonly selectChapter: (chapterId: string | null) => void;
  readonly setSidebarCollapsed: (collapsed: boolean) => void;
  readonly setOpenDialog: (dialog: WorkspaceDialog | null) => void;
  readonly setLastViewedWorkspaceTab: (tab: WorkspaceTab | null) => void;
  readonly reset: () => void;
}

export type WorkspaceUiState = WorkspaceUiData & WorkspaceUiActions;

export const INITIAL_WORKSPACE_UI_DATA: WorkspaceUiData = {
  selectedChapterId: null,
  sidebarCollapsed: false,
  openDialog: null,
  lastViewedWorkspaceTab: null
};

export const useWorkspaceUiStore = create<WorkspaceUiState>()((set) => ({
  ...INITIAL_WORKSPACE_UI_DATA,
  selectChapter: (selectedChapterId) => {
    set({ selectedChapterId });
  },
  setSidebarCollapsed: (sidebarCollapsed) => {
    set({ sidebarCollapsed });
  },
  setOpenDialog: (openDialog) => {
    set({ openDialog });
  },
  setLastViewedWorkspaceTab: (lastViewedWorkspaceTab) => {
    set({ lastViewedWorkspaceTab });
  },
  reset: () => {
    set(INITIAL_WORKSPACE_UI_DATA);
  }
}));

export function resetWorkspaceUiStore(): void {
  useWorkspaceUiStore.getState().reset();
}
