/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：独立计算原站会话行键，供登录竞争与期限夹具定位原行。
 */
import { createHash } from "node:crypto";

export function originKey(token: string): string {
  return "os:" + createHash("sha256").update(token, "utf8").digest("hex");
}
