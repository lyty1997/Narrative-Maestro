/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在服务端判定隔离协作开关，只把是否展示入口传给作者工作台。
 */

import { z } from "zod";
const local = z.object({ NODE_ENV: z.enum(["development", "test"]), LOCAL_CLI_ENABLED: z.literal("true") });
export function showLocalCli(source: NodeJS.ProcessEnv = process.env): boolean {
  return local.safeParse(source).success;
}
