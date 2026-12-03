/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义 PostgreSQL 可表示文本的共享 API 入站边界。
 */

import { z } from "zod";

/** Unicode 模式下合法代理对按一个码点处理；代理区单独命中即无法无损编码为 PostgreSQL UTF-8。 */
export const PostgresTextSchema = z
  .string()
  .refine((value) => !value.includes("\u0000") && !/[\uD800-\uDFFF]/u.test(value), {
    message: "PostgreSQL text/jsonb 不接受 NUL 或未配对的 Unicode 代理项"
  });
