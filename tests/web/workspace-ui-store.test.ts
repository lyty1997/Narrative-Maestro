/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：守卫 Zustand 只保存 UI 状态，并验证 auth epoch 使用的重置入口。
 */

import { afterEach, describe, expect, it } from "vitest";

import {
  INITIAL_WORKSPACE_UI_DATA,
  resetWorkspaceUiStore,
  useWorkspaceUiStore
} from "../../apps/web/src/stores/workspace-ui-store.ts";

const CHAPTER_ID = "018f0000-0000-7000-8000-000000000021";

afterEach(() => {
  resetWorkspaceUiStore();
});

describe("workspace UI Zustand boundary", () => {
  it("store shape 只含允许的 UI 数据与 actions，不镜像服务端实体", () => {
    const state = useWorkspaceUiStore.getState();
    expect(Object.keys(state).sort()).toEqual(
      [
        "lastViewedWorkspaceTab",
        "openDialog",
        "reset",
        "selectChapter",
        "selectedChapterId",
        "setLastViewedWorkspaceTab",
        "setOpenDialog",
        "setSidebarCollapsed",
        "sidebarCollapsed"
      ].sort()
    );

    const forbiddenServerState = [
      "project",
      "chapter",
      "outline",
      "rule",
      "autoReview",
      "writerPartial",
      "revision",
      "draftRevision",
      "authUser",
      "tenant",
      "contentMarkdown"
    ];
    forbiddenServerState.forEach((field) => {
      expect(Object.hasOwn(state, field)).toBe(false);
    });
  });

  it("UI 交互可更新，session epoch reset 恢复无敏感选择的初始 shape", () => {
    const actions = useWorkspaceUiStore.getState();
    actions.selectChapter(CHAPTER_ID);
    actions.setSidebarCollapsed(true);
    actions.setOpenDialog("publish");
    actions.setLastViewedWorkspaceTab("chapters");
    expect(useWorkspaceUiStore.getState()).toMatchObject({
      selectedChapterId: CHAPTER_ID,
      sidebarCollapsed: true,
      openDialog: "publish",
      lastViewedWorkspaceTab: "chapters"
    });

    resetWorkspaceUiStore();
    expect(useWorkspaceUiStore.getState()).toMatchObject(INITIAL_WORKSPACE_UI_DATA);
  });
});
