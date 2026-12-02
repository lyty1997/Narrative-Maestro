/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把已验证的 Director 历史和回合证据投影为页面动作权限与阶段只读状态。
 */

import type { DirectorHistory } from "./history.ts";
import type { DirectorTurnSnapshot, RetainedDirectorTurn } from "./turn-controller.ts";
import type { DirectorTurnState } from "./turn-reconciler.ts";

export interface DirectorStageReadiness {
  readonly hasSuccessfulPair: boolean;
  readonly mainTurnPending: boolean;
}

/** 未识别状态按未结算处理；GET 配对不代表原幂等 key 已结算。 */
function turnPending(turn: DirectorTurnState): boolean {
  switch (turn.status) {
    case "failed_final":
      return false;
    case "succeeded":
      return turn.settlement === null;
    case "optimistic":
    case "pending_reply":
    case "processing":
    case "retryable":
    case "outcome_unknown":
    case "conflict":
      return true;
    default:
      return true;
  }
}

function historyReadiness(history: DirectorHistory | undefined): {
  readonly hasSuccessfulPair: boolean;
  readonly latestPendingUserId: string | undefined;
} {
  const pairedUsers = new Set<string>();
  if (history) {
    for (const message of history.messages) {
      if (message.role !== "director") continue;
      const target = history.replyTarget(message.id);
      if (target?.kind === "paired") pairedUsers.add(target.user.id);
    }
  }
  const latestUser = history?.messages.findLast((message) => message.role === "user");
  return {
    hasSuccessfulPair: pairedUsers.size > 0,
    latestPendingUserId: latestUser && !pairedUsers.has(latestUser.id) ? latestUser.id : undefined
  };
}

/** 只使用索引验证过的 reply target；不通过相邻行或 optimistic 内容猜测配对。 */
export function selectDirectorStageReadiness(
  history: DirectorHistory | undefined,
  snapshot: DirectorTurnSnapshot
): DirectorStageReadiness {
  const { hasSuccessfulPair, latestPendingUserId } = historyReadiness(history);
  // GET 行不携带 key，不能用同 ID 的失败结局证明它属于被拒绝的本次发送。
  return {
    hasSuccessfulPair,
    mainTurnPending:
      snapshot.busy ||
      snapshot.reconciling ||
      latestPendingUserId !== undefined ||
      (snapshot.turn !== null && turnPending(snapshot.turn)) ||
      snapshot.retainedTurns.some(({ turn }) => turnPending(turn))
  };
}

/** 只把仍未结算的本地身份视为持有该消息；已拒绝的同 ID 不证明历史行归属于该 key。 */
export function hasUnownedPendingDirectorMessage(
  history: DirectorHistory | undefined,
  snapshot: DirectorTurnSnapshot
): boolean {
  const { latestPendingUserId } = historyReadiness(history);
  if (!latestPendingUserId) return false;
  const turns = snapshot.retainedTurns.map(({ turn }) => turn);
  if (snapshot.turn) turns.push(snapshot.turn);
  return !turns.some(
    (turn) => turnPending(turn) && turn.intent.body.client_message_id === latestPendingUserId
  );
}

export function visibleDirectorTurns(snapshot: DirectorTurnSnapshot): readonly RetainedDirectorTurn[] {
  return snapshot.turn && snapshot.traceId
    ? [...snapshot.retainedTurns, { turn: snapshot.turn, traceId: snapshot.traceId, error: snapshot.error }]
    : snapshot.retainedTurns;
}

/** 普通发送只用于全新意图或已有明确终态；未结算意图必须走显式新一轮入口。 */
export function canSendDirectorTurn(snapshot: DirectorTurnSnapshot): boolean {
  if (snapshot.busy || snapshot.reconciling) return false;
  if (snapshot.retainedTurns.some(({ turn }) => !knownUsableTurn(turn))) return false;
  const turn = snapshot.turn;
  if (!turn) return true;
  return turn.status === "failed_final" || (turn.status === "succeeded" && turn.settlement !== null);
}

export function canStartExplicitDirectorTurn(snapshot: DirectorTurnSnapshot): boolean {
  if (snapshot.busy || snapshot.reconciling || !snapshot.turn) return false;
  if (snapshot.retainedTurns.some(({ turn }) => !knownUsableTurn(turn))) return false;
  const turn = snapshot.turn;
  return (
    turn.status === "retryable" ||
    turn.status === "outcome_unknown" ||
    (turn.status === "succeeded" && turn.settlement === null)
  );
}

function knownUsableTurn(turn: DirectorTurnState): boolean {
  switch (turn.status) {
    case "optimistic":
    case "pending_reply":
    case "processing":
    case "retryable":
    case "outcome_unknown":
    case "succeeded":
    case "failed_final":
      return true;
    case "conflict":
    default:
      return false;
  }
}

export function canContinueDirectorTurn(turn: DirectorTurnState): boolean {
  return (
    turn.settlement === null &&
    (turn.status === "retryable" || turn.status === "outcome_unknown" || turn.status === "succeeded")
  );
}
