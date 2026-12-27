/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：让受管运行时检查的真实 API 在回环接口申请并报告内核分配的端口。
 */
import { startApiServer } from "../apps/api/src/start-server.ts";

if (!process.connected) throw new Error("运行时 API 缺少监督者连接");
if (process.argv[2] === "--audit-cli") {
  const { auditExternalCliRun } = await import("./lib/cli-api-audit.ts");
  auditExternalCliRun();
}
await startApiServer({ hostname: "127.0.0.1", port: 0 });
