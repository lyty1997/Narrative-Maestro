/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为 API 夹具集中声明未授权调用即失败的章节服务替身。
 */

import type { ChapterService, MaterialService } from "@narrative-maestro/core";

export function createUnexpectedChapterService(): ChapterService {
  const unexpected = (): Promise<never> => Promise.reject(new Error("当前测试不应调用 ChapterService"));
  return {
    createChapter: unexpected,
    createReviewDecision: unexpected,
    saveDraft: unexpected,
    discardDraft: unexpected,
    getDraft: unexpected,
    getChapter: unexpected,
    getChapterPlan: unexpected,
    getWorkbench: unexpected,
    getCatalog: unexpected,
    getChapterDetail: unexpected,
    getChapterWithContent: unexpected,
    listChapters: unexpected,
    publish: unexpected,
    revert: unexpected,
    listVersions: unexpected,
    getVersion: unexpected,
    diffVersions: unexpected
  };
}

export function createUnexpectedMaterialService(): MaterialService {
  const unexpected = (): Promise<never> => Promise.reject(new Error("当前测试不应调用 MaterialService"));
  return {
    adoptDraft: unexpected,
    keepVersion: unexpected,
    listHistory: unexpected,
    readVersion: unexpected,
    confirmPlan: unexpected,
    listPlans: unexpected,
    getPlan: unexpected
  };
}
