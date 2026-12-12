/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：使用已校验的服务配置启动 API 并报告启动故障。
 */
import { databaseErrorDiagnostic } from "@narrative-maestro/core";
import { startApiServer } from "./start-server.ts";

startApiServer().catch((err: unknown) => {
  console.error("[fatal] API 启动失败：", databaseErrorDiagnostic(err) ?? err);
  process.exit(1);
});
