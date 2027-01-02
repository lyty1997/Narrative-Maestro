/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：将作者的显式外部问题与提交分开，只在交回原轮时租用并追加主会话。
 */

import { createUuidV7 } from "@narrative-maestro/shared";
import type { RequestContext, TenantContext } from "../context.ts";
import type { TenantDb, IdempotentOutcome } from "../db/transaction.ts";
import { DomainError, ContentSafetyDomainError } from "../errors.ts";
import type {
  CliGrantRecord,
  CliTurnReceiptRecord,
  CliChatInput,
  CliReplyInput,
  CliQuestionRecord
} from "../repositories/cli-repository.ts";
import { buildContentSafetyAudit } from "./chapter-version-write.ts";
import { currentCliGrant, confirmCliWrite, requireCliBasis } from "./cli-basis.ts";
import type { CliCredential } from "../repositories/cli-pair.ts";
import { cliActor, requireCliGrant, checkCliExecutor } from "./cli-access.ts";
import type { CliServiceDeps } from "./cli-service.ts";
import { parseContentSafetyResult } from "./content-safety-service.ts";
import { computeRequestHash } from "./request-hash.ts";
import {
  mainTurnGuard,
  DirectorLeaseLostError,
  appendMessageEvent,
  type LeaseExecution
} from "./director-turn.ts";
import {
  DirectorMainTurnLeaseServiceClosedError,
  DirectorMainTurnLeaseUnavailableError
} from "./director-main-turn-lease.ts";

interface WebAuthor {
  readonly actor: TenantContext;
  readonly projectId: string;
  readonly grantId: string;
}
type TurnCommand = CliChatInput | CliReplyInput;
type Outcome = Promise<IdempotentOutcome<CliTurnReceiptRecord>>;
export interface CliDirectorService {
  chat(
    origin: CliCredential | WebAuthor,
    operationId: string,
    input: CliChatInput,
    request: RequestContext
  ): Outcome;
  reply(code: CliCredential, operationId: string, input: CliReplyInput, request: RequestContext): Outcome;
}
export async function cliMain(tx: TenantDb, grant: CliGrantRecord) {
  if (!grant.directorChat) throw new DomainError("cli.scope_denied");
  const main = await tx.conversations.findMainByProject(grant.projectId);
  if (main?.deletedAt !== null) throw new DomainError("cli.resource_not_found");
  return main;
}
async function active(tx: TenantDb, origin: CliCredential | WebAuthor) {
  if (typeof origin === "string" || !("actor" in origin)) return requireCliGrant(tx, origin);
  await tx.cli.lockSource(origin.projectId, origin.grantId);
  const grant = await tx.cli.findById(origin.projectId, origin.grantId);
  if (!grant) throw new DomainError("cli.resource_not_found");
  return requireCliGrant(tx, grant.pairCode);
}

function superseded(): never {
  throw new DomainError("director.turn_superseded");
}
async function coordinated<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (
      error instanceof DirectorLeaseLostError ||
      error instanceof DirectorMainTurnLeaseServiceClosedError ||
      error instanceof DirectorMainTurnLeaseUnavailableError
    ) {
      throw new DomainError("system.dependency_unavailable", {
        params: { dependency: "coordination" },
        idempotencyFinal: false
      });
    }
    throw error;
  }
}
async function appendPair(
  tx: TenantDb,
  actor: TenantContext,
  request: RequestContext,
  conversationId: string,
  question: CliQuestionRecord,
  input: CliReplyInput
) {
  const shared = {
    projectId: question.projectId,
    conversationId,
    taskId: question.id,
    externalRevision: question.expectedRevision
  };
  const user = await tx.conversations.appendUserMessage({
    ...shared,
    content: question.content,
    clientMessageId: question.clientMessageId
  });
  if (user.kind === "message_id_conflict")
    throw new DomainError("director.message_id_conflict", {
      params: { client_message_id: question.clientMessageId }
    });
  if (user.kind !== "appended" || user.message.sequence !== question.expectedRevision + 1) superseded();
  const director = await tx.conversations.appendDirectorMessageIfCurrent({
    ...shared,
    content: input.content,
    directorMessageId: createUuidV7(),
    anchorMessageId: user.message.id,
    anchorSequence: user.message.sequence
  });
  if (director.kind !== "appended" || director.message.sequence !== user.message.sequence + 1) superseded();
  await appendMessageEvent(tx, actor, request, user.message);
  await appendMessageEvent(tx, actor, request, director.message);
  return director.message.id;
}

export function createCliDirectorService(deps: CliServiceDeps): CliDirectorService {
  async function execute(
    origin: CliCredential | WebAuthor,
    operationId: string,
    command: TurnCommand,
    request: RequestContext
  ): Outcome {
    const input = { ...command };
    const actor =
      typeof origin === "string" || !("actor" in origin) ? await cliActor(deps, origin) : origin.actor;
    const read = () =>
      deps.withTenantTransaction(actor, async (tx) => {
        const grant = await active(tx, origin);
        const main = await cliMain(tx, grant);
        return { grant, main };
      });
    // 只在幂等检查确认新交回之后申请租约。等待助手、重放、查回和授权本身均不占用。
    const { grant, main } = await read();
    const answering = "turnId" in input;
    const operationType = answering ? "cli.director.reply" : "cli.director.chat";
    const guard = mainTurnGuard(deps, actor, main.id);
    try {
      const outcome = await deps.withIdempotentUnitOfWork<CliTurnReceiptRecord, LeaseExecution | null>(
        actor,
        {
          operationType,
          idempotencyKey: operationType + ":" + operationId,
          successStatus: 201,
          requestHash: computeRequestHash(operationType, { grantId: grant.id, ...input }),
          resourceType: "cli_director_turn",
          resourceIdOf: (r) => r.id,
          toSnapshot: deps.toTurnSnapshot,
          onFinalFailure: buildContentSafetyAudit({
            ctx: actor,
            requestContext: request,
            chapterId: grant.chapterId,
            actorType: answering ? "director" : "user",
            resolveBlockedProjectId: () => grant.projectId
          }),
          externalEffect: async () => {
            if (!answering) return null;
            // 委托和入口签发后不可更改。原号改签先由幂等摘要拒绝，新的错误署名不能抢占主会话。
            checkCliExecutor(grant, "director.reply", input.executor ?? undefined);
            try {
              return await coordinated(() => guard.acquire());
            } catch (error) {
              if (
                error instanceof DomainError &&
                error.code === "director.turn_in_progress" &&
                (await read()).main.revision !== input.expectedRevision
              )
                superseded();
              throw error;
            }
          }
        },
        async (tx, execution) => {
          // 所有主会话写者先排他锁作品，授权和各份材料按同一顺序复核。旧版不能拼接到新消息。
          const project = await tx.projects.lockActiveProjectById(grant.projectId, "update");
          if (!project) throw new DomainError("cli.grant_invalid");
          const grantSource = typeof origin === "string" || !("actor" in origin) ? origin : grant.pairCode;
          const current = await requireCliGrant(tx, grantSource, "update");
          if (current.id !== grant.id) throw new DomainError("cli.grant_invalid");
          const conversation = await cliMain(tx, current);
          if (
            (await tx.cli.receipt(current, operationId)) ||
            (await tx.cli.director.receipt(current, operationId))
          )
            throw new DomainError("request.idempotency_conflict");
          if (current.basisId !== input.basisId) throw new DomainError("cli.basis_changed");
          await requireCliBasis(tx, current);
          const question = answering ? await tx.cli.director.question(current, input.turnId) : null;
          if (answering && !question) throw new DomainError("cli.resource_not_found");
          if (
            conversation.id !== main.id ||
            conversation.revision !== input.expectedRevision ||
            (question && question.expectedRevision !== input.expectedRevision)
          )
            superseded();
          if (project.status !== "INSPIRATION" && project.status !== "OUTLINE")
            throw new DomainError("project.invalid_transition", {
              params: { from_status: project.status, to_status: "OUTLINE" }
            });
          if (!answering) {
            if (await tx.cli.director.pending(current, conversation.revision))
              throw new DomainError("director.turn_in_progress", { idempotencyFinal: false });
            if (await tx.conversations.findMessageById(project.id, conversation.id, input.clientMessageId))
              throw new DomainError("director.message_id_conflict", {
                params: { client_message_id: input.clientMessageId }
              });
          }
          const source = answering ? "inspiration" : "chat_input";
          const checked = parseContentSafetyResult(
            await deps.contentSafetyService.check(input.content, source)
          );
          if (!checked.ok) throw new ContentSafetyDomainError(source, checked);
          await currentCliGrant(tx, current);
          if (!answering)
            return confirmCliWrite(
              tx,
              current,
              await tx.cli.director.ask(current, main.id, operationId, input)
            );
          if (!question || !execution) throw new Error("交回缺失原轮或主会话写权");
          await coordinated(execution.assertActive);
          const assistantId = await appendPair(tx, actor, request, main.id, question, input);
          const receipt = await tx.cli.director.answer(current, operationId, input, assistantId);
          await coordinated(execution.assertActive);
          return confirmCliWrite(tx, current, receipt);
        }
      );
      if (outcome.replayed) await read();
      return outcome;
    } finally {
      await guard.close();
    }
  }
  return { chat: execute, reply: execute };
}
