/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：启动 API HTTP 服务并管理进程级运行时生命周期。
 */

/**
 * 生产/dev 启动入口：校验配置（生产硬断言失败即退出）→ 装配 container（真 PG）→ createApp → serve。
 */
import { serve } from "@hono/node-server";
import { ZodError } from "zod";

import { createApp } from "./app.ts";
import type { AppConfig } from "./config/env.ts";
import { loadAppConfig } from "./config/env.ts";
import { buildContainer } from "./container.ts";
import { rootLogger } from "./lib/logger.ts";

// 配置校验失败（含「生产启用 dev 登录」硬断言）→ 打印后退出，绝不降级继续。
function loadConfigOrExit(): AppConfig {
  try {
    return loadAppConfig(process.env);
  } catch (err) {
    const detail = err instanceof ZodError ? err.issues.map((i) => i.message).join("; ") : String(err);
    console.error(`[fatal] API 配置校验失败，拒绝启动：${detail}`);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const config = loadConfigOrExit();
  const container = await buildContainer(config, process.env);
  const app = createApp({
    authService: container.authService,
    projectService: container.projectService,
    chapterService: container.chapterService,
    ruleService: container.ruleService,
    config
  });
  // 端口由 loadAppConfig 经 zod 校验后给出（#46：不再自读 process.env['PORT']，越界/非法在配置校验阶段已 fail-fast）。
  const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
    console.log(`API listening on http://127.0.0.1:${info.port}`);
  });

  // 优雅关闭：收到终止信号 → 先停止接收新 HTTP 连接（server.close）→ container 停续租并释放 Valkey/DB → 退出。
  // 顺序固定「先 HTTP 后外部连接」：避免在途请求拿到已被关闭的资源。guard 防同一进程被重复信号触发多次关闭；
  // 10s 超时兜底防 close 卡死（如 postgres.js 在途事务迟迟不结束），与编排层 SIGKILL fallback 对齐。
  let shuttingDown = false;
  // reason=关闭原因（信号名或致命错误名）；exitCode=正常关闭退出码——信号触发用 0，
  // 致命错误（未捕获异常/未处理 rejection）用 1，让编排层的 restart 策略把进程重新拉起。
  const shutdown = (reason: string, exitCode = 0): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`收到 ${reason}，开始优雅关闭…`);
    // unref：兜底 timer 不应自己拖住事件循环阻止进程正常退出。
    const forceExit = setTimeout(() => {
      console.error("优雅关闭超时（10s），强制退出。");
      process.exit(1);
    }, 10_000);
    forceExit.unref();
    server.close((httpErr) => {
      // server.close 回调里再关 container：此刻已无新连接进来，停止 timer、等待任务并 drain socket。
      void container
        .close()
        .then(() => {
          const hadError = httpErr !== undefined;
          if (hadError) {
            console.error("HTTP server 关闭出错：", httpErr);
          }
          process.exit(hadError ? 1 : exitCode);
        })
        .catch((closeErr: unknown) => {
          console.error("关闭 API 外部资源出错：", closeErr);
          process.exit(1);
        });
    });
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      shutdown(signal);
    });
  }

  // 进程级兜底：未捕获异常 / 未处理的 Promise rejection 意味着进程状态已不可信——
  // 先结构化记录（fatal + stack）让失败可见、绝不静默（对齐「不埋雷」规范），再走优雅关闭 + exit(1)，
  // 由编排层 restart 拉起，而非带病继续运行。Node 默认也会因此杀进程，这里显式接管以确保 DB 连接被 drain。
  process.on("uncaughtException", (err: Error) => {
    rootLogger.fatal(
      { event: "process.uncaught_exception", err_message: err.message, stack: err.stack },
      "未捕获异常，触发优雅关闭"
    );
    shutdown("uncaughtException", 1);
  });
  process.on("unhandledRejection", (reason: unknown) => {
    const detail =
      reason instanceof Error
        ? { err_message: reason.message, stack: reason.stack }
        : { err_message: String(reason) };
    rootLogger.fatal(
      { event: "process.unhandled_rejection", ...detail },
      "未处理的 Promise rejection，触发优雅关闭"
    );
    shutdown("unhandledRejection", 1);
  });
}

main().catch((err: unknown) => {
  console.error("[fatal] API 启动失败：", err);
  process.exit(1);
});
