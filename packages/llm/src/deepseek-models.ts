/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：集中维护 M1 DeepSeek canonical 模型及其 provider 容量元数据。
 */

import type { ModelId } from "./contract.ts";

export const DEFAULT_M1_DEEPSEEK_MODEL: ModelId = "deepseek-v4-flash";
export const FLASH_MODEL = "deepseek-flash";
export function isFlashModel(name: string): boolean {
  return name === FLASH_MODEL || name === DEFAULT_M1_DEEPSEEK_MODEL;
}
export const DEEPSEEK_M1_CONTEXT_LIMIT = 1_000_000;

export const DEFAULT_DEEPSEEK_CONTEXT_LIMITS: Readonly<Record<ModelId, number>> = {
  [FLASH_MODEL]: DEEPSEEK_M1_CONTEXT_LIMIT,
  [DEFAULT_M1_DEEPSEEK_MODEL]: DEEPSEEK_M1_CONTEXT_LIMIT
};
