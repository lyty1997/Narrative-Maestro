/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：站内与外部主会话共用的租约生命周期、持有者检查和消息事件。
 */

import type { TenantDb } from "../db/transaction.ts";
import type { TenantContext, RequestContext, ConversationId } from "../context.ts";
import type { ConversationMessageRecord } from "../domain/records.ts";
import { DomainError } from "../errors.ts";
import { sha256Hex } from "./content-hash.ts";
import type {
  DirectorLeaseRenewalSupervisor,
  DirectorMainTurnLease,
  DirectorMainTurnLeaseService
} from "./director-main-turn-lease.ts";

export class DirectorLeaseLostError extends Error {
  constructor(cause?: unknown) {
    super("Director 主 turn 租约已失效", cause === undefined ? undefined : { cause });
    this.name = "DirectorLeaseLostError";
  }
}

function messageEventPayload(message: Readonly<ConversationMessageRecord>): unknown {
  const base = {
    conversation_id: message.conversationId,
    message_id: message.id,
    sequence: message.sequence,
    role: message.role,
    task_id: message.taskId,
    content_hash: sha256Hex(message.content),
    char_count: message.content.length
  };
  return message.role === "user"
    ? { ...base, client_message_id: message.id }
    : { ...base, reply_to_message_id: message.replyToMessageId };
}

export async function appendMessageEvent(
  tx: TenantDb,
  ctx: Readonly<TenantContext>,
  requestContext: Readonly<RequestContext>,
  message: Readonly<ConversationMessageRecord>
): Promise<void> {
  await tx.eventStore.append({
    tenantId: ctx.tenantId,
    projectId: message.projectId,
    kind: "conversation.message_added",
    kindVersion: 2,
    actorType: message.role === "user" ? "user" : "director",
    actorId: ctx.userId,
    entityRef: { kind: "conversation", id: message.conversationId },
    payload: messageEventPayload(message),
    traceId: requestContext.traceId
  });
}

export interface LeaseExecution {
  readonly lease: DirectorMainTurnLease;
  readonly signal: AbortSignal;
  readonly assertActive: () => Promise<void>;
  readonly loss: () => Error | null;
}

export function mainTurnGuard(
  deps: {
    readonly leaseService: DirectorMainTurnLeaseService;
    readonly onBackgroundError?: (context: string, error: unknown) => void;
  },
  ctx: Readonly<TenantContext>,
  conversationId: ConversationId
) {
  let lease: DirectorMainTurnLease | undefined;
  let supervisor: DirectorLeaseRenewalSupervisor | undefined;
  let loss: Error | null = null;
  const controller = new AbortController();
  let watcher: Promise<void> | undefined;
  const assertNotLost = (): void => {
    if (loss !== null) throw new DirectorLeaseLostError(loss);
  };

  return {
    async acquire(): Promise<LeaseExecution> {
      const acquired = await deps.leaseService.acquire(ctx.tenantId, conversationId);
      if (!acquired.acquired) {
        throw new DomainError("director.turn_in_progress", {
          params: { conversation_id: conversationId },
          idempotencyFinal: false
        });
      }
      const acquiredLease = acquired.lease;
      lease = acquiredLease;
      supervisor = deps.leaseService.startRenewal(acquiredLease);
      watcher = supervisor.outcome.then((outcome) => {
        if (outcome.kind === "stopped") return;
        loss = outcome.kind === "dependency_unavailable" ? outcome.error : new DirectorLeaseLostError();
        controller.abort(loss);
      });
      return {
        lease: acquiredLease,
        signal: controller.signal,
        loss: () => loss,
        assertActive: async () => {
          assertNotLost();
          const owned = await deps.leaseService.isOwner(acquiredLease);
          // renewal watcher 可能在 owner probe await 期间已判定失权；旧 probe 的 true 不能重新放行业务写。
          assertNotLost();
          if (!owned) {
            loss = new DirectorLeaseLostError();
            controller.abort(loss);
            throw loss;
          }
        }
      };
    },
    async close(): Promise<void> {
      if (supervisor !== undefined) await supervisor.stop();
      if (watcher !== undefined) await watcher;
      if (lease !== undefined) {
        try {
          await deps.leaseService.release(lease);
        } catch (releaseError) {
          deps.onBackgroundError?.("director.lease.release", releaseError);
        }
      }
    }
  };
}
