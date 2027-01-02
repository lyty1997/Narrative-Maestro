/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：启动 API HTTP 服务并管理进程级运行时生命周期。
 */

/**
 * 生产/dev 启动入口：校验配置（生产硬断言失败即退出）→ 装配 container（真 PG）→ createApp → serve。
 */
import crypto from "node:crypto";
import { serve } from "@hono/node-server";
import { databaseErrorDiagnostic } from "@narrative-maestro/core";
import { ZodError } from "zod";

import type { CliTransport } from "./cli/transport.ts";
import { createApp } from "./app.ts";
import type { AppConfig } from "./config/env.ts";
import { loadAppConfig } from "./config/env.ts";
import { buildContainer } from "./container.ts";
import { errorLogFields, rootLogger } from "./lib/logger.ts";

const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 45_000;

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

export async function startApiServer(bind?: { port: number; hostname: string }): Promise<void> {
  const config = loadConfigOrExit();
  if (config.selfHostedOrigin && typeof crypto.argon2 !== "function")
    throw new Error("原站登录需要支持 Argon2 的 Node.js 运行时");
  if (
    (config.localCliEnabled || config.selfHostedOrigin) &&
    bind !== undefined &&
    bind.hostname !== "127.0.0.1"
  ) {
    throw new Error("本机协作只能绑定 127.0.0.1");
  }
  const container = await buildContainer(config, process.env);
  let transport: CliTransport | undefined;
  try {
    // 只有常规写作机入口能接管系统登记。指定临时监听地址的受管演练只启用自身回环，
    // 不读取宿主 SSH 设置，也不能让真实设备连入临时作者和样书。
    if ((config.localCliEnabled || config.selfHostedPairing) && bind === undefined) {
      const { openCliTransport } = await import("./cli/transport.ts");
      // 仅供固定清单在进程内调用，复用真实 API 中间件，不解析外部上游地址。
      transport = await openCliTransport(
        container.cliService,
        Object.assign((request: Request) => app.fetch(request), { session: config.session })
      );
    }
  } catch {
    await container.close();
    throw new Error("受限连接无法核实，请检查本机准备状态");
  }
  const devicePairing = transport
    ? (await import("./cli/pairing.ts")).createDevicePairing(container.cliService)
    : undefined;
  const app = createApp({
    ...(devicePairing && { devicePairing }),
    authService: container.authService,
    cliService: container.cliService,
    valkeyClient: container.valkeyClient,
    projectService: container.projectService,
    chapterService: container.chapterService,
    materialService: container.materialService,
    ruleService: container.ruleService,
    outlineService: container.outlineService,
    directorService: container.directorService,
    directorSideService: container.directorSideService,
    writerGenerationService: container.writerGenerationService,
    reviewerService: container.reviewerService,
    config
  });
  // 端口由 loadAppConfig 经 zod 校验后给出（#46：不再自读 process.env['PORT']，越界/非法在配置校验阶段已 fail-fast）。
  const listener = bind ?? {
    port: config.port,
    ...(config.isProduction && !config.selfHostedOrigin ? {} : { hostname: "127.0.0.1" })
  };
  const server = serve({ fetch: app.fetch, ...listener }, (info) => {
    const host = info.family === "IPv6" ? `[${info.address}]` : info.address;
    console.log(`API listening on http://${host}:${info.port}`);
    if (process.connected) process.send?.({ type: "api-listening", port: info.port }, () => undefined);
  });

  // 优雅关闭：收到终止信号 → 停止接收新 HTTP 连接并立即取消 Writer 执行 → HTTP drain 后关闭 Valkey/DB → 退出。
  // Writer 必须在 server.close 等待长 SSE 前先收到 shutdown signal，否则活跃生成可能让 HTTP close 卡到强退；
  // 其它外部连接仍等 HTTP drain 后再关，避免普通在途请求拿到已被关闭的资源。guard 防重复信号触发多次关闭；
  // 45s 超时兜底覆盖 app pool 的 30s 全局 statement_timeout、Writer 暂停事务及租约释放；若仍未收敛才强退。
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
      console.error("优雅关闭超时（45s），强制退出。");
      process.exit(1);
    }, GRACEFUL_SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();
    // 先停止定时扫描和在途 Director 的唤醒。close 同步取消执行，容器再统一等待任务退出。
    void container.writingCoordinator.close().catch((err: unknown) => {
      rootLogger.error(
        { event: "writing.shutdown_failed", ...errorLogFields(err) },
        "候选写作协调器关闭失败"
      );
    });
    // HTTP 可能还在排空长连接。立即接管套接字关闭的成败，任一失败仍须关闭数据库。
    devicePairing?.close();
    const drained = Promise.allSettled([transport?.close(), container.cliService.closeContextReads()]);
    server.close((httpErr) => {
      // server.close 回调里再关 container：此刻已无新连接进来，停止 timer、等待任务并 drain socket。
      void drained
        .then(async (results) => {
          const cliFailed = results.some((result) => result.status === "rejected");
          if (cliFailed) rootLogger.error({ event: "cli.transport_shutdown_failed" }, "关闭专用连接失败");
          if (httpErr !== undefined) {
            console.error("HTTP server 关闭出错：", databaseErrorDiagnostic(httpErr) ?? httpErr);
          }
          await container.close();
          process.exit(httpErr !== undefined || cliFailed ? 1 : exitCode);
        })
        .catch((closeErr: unknown) => {
          console.error("关闭 API 外部资源出错：", databaseErrorDiagnostic(closeErr) ?? closeErr);
          process.exit(1);
        });
    });
    // 先同步停止协调器接单，再取消 Reviewer，避免 shutdown 期间重新派发。
    void container.autoReviewCoordinator.close().catch(() => {
      rootLogger.error({ event: "auto_review.shutdown_failed" }, "自动审核协调器关闭失败");
    });
    // `close()` 幂等；这里只提前触发任务级 abort，让 SSE 主动收敛，完整资源关闭仍由上方回调统一验错。
    void container.writerGenerationService.close().catch((writerCloseErr: unknown) => {
      rootLogger.error(
        {
          event: "writer.shutdown_failed",
          ...errorLogFields(writerCloseErr)
        },
        "Writer 关闭失败，等待 container 关闭流程汇总错误"
      );
    });
    void container.reviewerService.close().catch((reviewerCloseErr: unknown) => {
      rootLogger.error(
        {
          event: "reviewer.shutdown_failed",
          ...errorLogFields(reviewerCloseErr)
        },
        "Reviewer 关闭失败，等待 container 关闭流程汇总错误"
      );
    });
    void container.directorSideService.close().catch((sideCloseErr: unknown) => {
      rootLogger.error(
        {
          event: "director_side.shutdown_failed",
          ...errorLogFields(sideCloseErr)
        },
        "Director side 提前关闭失败"
      );
    });
    // Director 的 HTTP 断开不是 provider cancel；close 只停止接收新 turn，并等待已受管任务持久化终态。
    void container.directorService.close().catch((directorCloseErr: unknown) => {
      rootLogger.error(
        {
          event: "director.shutdown_failed",
          ...errorLogFields(directorCloseErr)
        },
        "Director 关闭失败，等待 container 关闭流程汇总错误"
      );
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
      { event: "process.uncaught_exception", ...errorLogFields(err) },
      "未捕获异常，触发优雅关闭"
    );
    shutdown("uncaughtException", 1);
  });
  process.on("unhandledRejection", (reason: unknown) => {
    const detail = errorLogFields(reason);
    rootLogger.fatal(
      { event: "process.unhandled_rejection", ...detail },
      "未处理的 Promise rejection，触发优雅关闭"
    );
    shutdown("unhandledRejection", 1);
  });
}
