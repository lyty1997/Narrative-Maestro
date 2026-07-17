/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 PostgreSQL 可表示文本的共享 API 入站边界。
 */

import { z } from "zod";

/** PostgreSQL text/jsonb 无法表示 U+0000；必须在进入 service、UoW 或外部副作用前拒绝。 */
export const PostgresTextSchema = z.string().refine((value) => !value.includes("\u0000"), {
  message: "PostgreSQL text/jsonb 不接受 NUL"
});
