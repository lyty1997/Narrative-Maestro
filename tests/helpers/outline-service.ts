/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为无关 API 测试提供调用即失败的大纲服务替身。
 */

import type { OutlineService } from "@narrative-maestro/core";

export function createUnexpectedOutlineService(): OutlineService {
  const unexpected = (): Promise<never> => Promise.reject(new Error("当前测试不应调用 OutlineService"));
  return {
    getTree: unexpected,
    createOutline: unexpected,
    patchOutline: unexpected,
    deleteOutline: unexpected
  };
}
