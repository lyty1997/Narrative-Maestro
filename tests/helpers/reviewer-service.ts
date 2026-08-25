/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为不涉及 Reviewer 的 API 测试提供明确拒绝调用的最小服务替身。
 */

import type { ReviewerService } from "@narrative-maestro/core";

function unexpected(): Promise<never> {
  return Promise.reject(new Error("当前测试不应调用 ReviewerService"));
}

export function createUnexpectedReviewerService(): ReviewerService {
  return {
    review: unexpected,
    close: () => Promise.resolve()
  };
}
