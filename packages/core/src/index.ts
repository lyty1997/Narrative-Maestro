/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：汇总并导出 Core 包对外公开的领域能力。
 */

/**
 * @narrative-maestro/core 公共出口。
 *
 * 服务端内部类型契约：上下文 + domain record/command + Repository/Service 接口 + 事务 helper 签名。
 * 全部传输无关，不含 PG 实现（A.05）、不含 wire DTO（只在 apps/api 边界映射）。
 */
export * from "./context.ts";
export * from "./repositories/cli-repository.ts";
export type { CliCredential, CliSessionProof, CliChannel } from "./repositories/cli-pair.ts";
export { deviceRegistry, deviceAnswer, enrollment, transfer } from "./services/cli-device.ts";
export { cliSessionProof } from "./services/cli-pair.ts";
export * from "./services/cli-service.ts";
export * from "./domain/records.ts";
export * from "./domain/review-report.ts";
export * from "./domain/auto-review-events.ts";
export * from "./services/auto-review-request.ts";
export * from "./services/auto-review-coordinator.ts";
export * from "./repositories/auto-review-scan-repository.ts";
export * from "./domain/commands.ts";
export * from "./repositories/project-repository.ts";
export * from "./repositories/volume-repository.ts";
export * from "./repositories/material-history.ts";
export * from "./repositories/rule-repository.ts";
export * from "./repositories/outline-repository.ts";
export * from "./repositories/chapter-repository.ts";
export * from "./repositories/chapter-version-repository.ts";
export * from "./domain/director-writing.ts";
export * from "./domain/writing-attempt.ts";
export type { WritingJob } from "./repositories/writing-attempts.ts";
export type { WritingView } from "./services/writing-query.ts";
export * from "./services/writing-context.ts";
export * from "./services/writing-execution.ts";
export * from "./services/writing-coordinator.ts";
export { createWritingScan } from "./repositories/pg/writing-scan.ts";
export * from "./services/writing-lease.ts";
export * from "./repositories/conversation-repository.ts";
export * from "./repositories/review-report-repository.ts";
export * from "./repositories/usage-repository.ts";
export * from "./repositories/eventstore-repository.ts";
export * from "./repositories/idempotency-repository.ts";
export * from "./repositories/tenant-repository.ts";
export * from "./repositories/auth-repository.ts";
export * from "./db/client.ts";
export * from "./db/auto-review-scan-pool.ts";
export * from "./db/auto-review-settlement-pool.ts";
export * from "./db/env.ts";
export * from "./db/raw-sql.ts";
export * from "./db/transaction.ts";
export * from "./repositories/pg/index.ts";
export * from "./errors.ts";
export * from "./services/request-hash.ts";
export * from "./services/content-hash.ts";
export * from "./services/content-safety-service.ts";
export * from "./services/llm-gateway-evidence.ts";
export * from "./services/context-orchestrator.ts";
export * from "./services/director-context-source.ts";
export * from "./services/director-side-anchor-reader.ts";
export * from "./services/director-side-thread-store.ts";
export * from "./services/director-side-turn-lease.ts";
export * from "./services/director-side-context-source.ts";
export * from "./services/director-side-audit.ts";
export * from "./services/director-side-service.ts";
export * from "./services/tool-registry.ts";
export * from "./services/writer-context-source.ts";
export * from "./services/writer-generation-service.ts";
export * from "./services/reviewer-context-source.ts";
export * from "./services/reviewer-service.ts";
export * from "./services/chapter-stream-lease.ts";
export * from "./services/director-main-turn-lease.ts";
export * from "./services/director-service.ts";
export * from "./services/conflict-translation.ts";
export * from "./services/idempotent-uow.ts";
export * from "./services/git-repo-provisioner.ts";
export * from "./services/git-content-store.ts";
export * from "./services/git-history-reader.ts";
export * from "./services/chapter-diff.ts";
export * from "./adapters/gitea/client.ts";
export * from "./adapters/gitea/env.ts";
export * from "./adapters/valkey/client.ts";
export * from "./adapters/valkey/env.ts";
export * from "./services/project-service.ts";
export * from "./services/rule-service.ts";
export * from "./services/material-service.ts";
export * from "./services/outline-service.ts";
export * from "./services/chapter-service.ts";
export * from "./services/auth-service.ts";
export * from "./services/web-author.ts";
export * from "./services/origin-auth.ts";
