/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：绑定章节审核控制器和当前两次详情读取，区分报告展示与本轮决定权限。
 */

import { useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import type { ReviewDecision } from "@narrative-maestro/shared";
import { ChapterLockUnavailableError } from "../chapters/chapter-lock.ts";
import { DraftReadMismatchError } from "../chapters/draft-read.ts";
import { presentApiError } from "../../api/errors.ts";
import { qk } from "../../api/query-keys.ts";
import type { ChapterDetailSlotProps } from "../chapters/chapter-detail.tsx";
import { useChapterDetail, type ChapterRoute } from "../chapters/use-chapter-detail.ts";
import { currentReviewPair, type ReviewAccess, type ReviewPair } from "./decision-authority.ts";
import { ReviewDecisionController, decisionActions, type DecisionState } from "./decision.ts";
import { presentReview, type ReviewPresentation } from "./report.ts";

interface BoundController {
  readonly controller: ReviewDecisionController;
  readonly state: DecisionState;
  readonly access: ReviewAccess;
}

export interface ReviewSession {
  readonly bound: BoundController | null;
  readonly report: ReviewPresentation;
  readonly route: ChapterRoute;
}

export interface DecisionControls {
  readonly message: string | null;
  readonly state: DecisionState;
  readonly action:
    | { readonly kind: "none" }
    | { readonly kind: "acquire" | "continue" | "refresh"; readonly run: () => void }
    | {
        readonly kind: "choose";
        readonly decisions: readonly ReviewDecision[];
        readonly selected: ReviewDecision | null;
        readonly hasDraft: boolean;
        readonly select: (decision: ReviewDecision) => void;
        readonly cancel: () => void;
        readonly confirm: (() => void) | null;
      };
}

export function useReviewSession(
  slot: ChapterDetailSlotProps,
  access: ReviewAccess & { readonly route: ChapterRoute }
): ReviewSession {
  const client = useQueryClient();
  const [bound, setBound] = React.useState<BoundController | null>(null);
  const { route } = access;
  React.useLayoutEffect(() => {
    // 订阅只在提交后建立。状态交接或详情保留期间继续保管原决定，离页时才归还资源。
    const controller = new ReviewDecisionController(client, route, access, (state) => {
      setBound({ controller, state, access });
    });
    setBound({ controller, state: controller.state, access });
    return () => {
      controller.dispose();
    };
  }, [access, client, route]);
  const report = React.useMemo(() => presentReview(route, slot.chapter), [slot.chapter, route]);
  return { bound: bound?.access === access ? bound : null, report, route };
}

function notice(state: DecisionState, chapter: ChapterDetailSlotProps["chapter"]): string | null {
  switch (state.kind) {
    case "idle":
    case "ready":
      return null;
    case "checking":
      return "正在申请本章编辑权，重新核对正文、报告和工作稿。";
    case "busy":
      return "本章正在另一页编辑。那边退出编辑后，你就可以在这里作决定。";
    case "unsafe":
      return "还不确定最新的修改有没有备份，请先回到编辑器检查工作稿。";
    case "rejected":
      return state.error instanceof ChapterLockUnavailableError ||
        state.error instanceof DraftReadMismatchError
        ? state.error.message
        : presentApiError(state.error).message;
    case "changed":
      return "本章内容或编辑权限已变化，请查看最新的报告和正文，再作决定。";
    case "sending":
      return "正在提交审核决定…";
    case "checking_result":
      return "正在核对原决定和当前章节。";
    case "outcome_unknown":
      return (state.readError ? "本次核对未完成。" : "") + "还不能确定这次决定是否已提交，请继续查看结果。";
    case "refreshing":
      return "正在查看最新章节和报告。";
    case "refresh_failed":
      return "决定已提交，暂时看不到最新章节。请重新加载本章。";
    case "succeeded":
      // 旧确认只证明原操作成功。同文重新送审也会换报告，不能把决定贴到新的审核上。
      if (
        chapter.latest_review?.id.toLowerCase() !== state.operation.reportId ||
        chapter.status === "USER_REVIEW"
      )
        return null;
      if (
        chapter.revision !== state.operation.revision + 1 ||
        chapter.git_ref !== state.operation.gitRef ||
        chapter.status !== state.operation.body.decision
      )
        return "决定已提交。本章又有了变化，请查看最新版本。";
      return {
        APPROVED: "正式版已通过。",
        REVISING: "本章已退回修改。",
        BLOCKED: "本章已暂停自动生成，你仍可以自己写。"
      }[state.operation.body.decision];
  }
}

export function bindDecisions(
  bound: BoundController | null,
  pair: ReviewPair | null,
  slot: ChapterDetailSlotProps
): DecisionControls {
  const state = bound?.state ?? { kind: "idle" };
  const action = bound && slot.interactive ? bindAction(bound, pair) : { kind: "none" as const };
  return { state, action, message: notice(state, slot.chapter) };
}

function bindAction(bound: BoundController, pair: ReviewPair | null): DecisionControls["action"] {
  const { controller, state } = bound;
  const action = decisionActions(state, pair);
  switch (action.kind) {
    case "none":
      return action;
    case "acquire":
      return {
        kind: "acquire",
        run: () => {
          void controller.prepare(action.pair);
        }
      };
    case "refresh":
      return {
        kind: "refresh",
        run: () => {
          void controller.retryRefresh(action.previous);
        }
      };
    case "continue":
      return {
        kind: "continue",
        run: () => {
          void controller.continue(action.previous);
        }
      };
    case "choose": {
      const { choice } = action;
      return {
        kind: "choose",
        decisions: action.decisions,
        selected: choice.selection,
        hasDraft: choice.draft !== null,
        cancel: () => {
          controller.cancel(choice);
        },
        select: (decision) => {
          controller.select(choice, decision);
        },
        confirm: action.canConfirm
          ? () => {
              void controller.confirm(choice);
            }
          : null
      };
    }
  }
}

export interface ReviewReading {
  readonly report: Exclude<ReviewPresentation, { kind: "hidden" }>;
  readonly controls: DecisionControls;
  readonly markdown: string | null;
  readonly gitRef: string | null;
  readonly revision: number;
  readonly pending: boolean;
  readonly problem: string | null;
  readonly current: boolean;
  readonly retry: (() => void) | null;
}

export function useReviewReading(
  slot: ChapterDetailSlotProps,
  session: ReviewSession & { readonly report: ReviewReading["report"] }
): ReviewReading {
  const client = useQueryClient();
  const { chapter, interactive } = slot;
  const { report, route, bound } = session;
  const query = useChapterDetail(route.projectId, route.chapterId, true);
  const text = query.publishedVersion;
  const markdown = text?.gitRef === chapter.git_ref ? text.markdown : null;
  // 资格检查必须与本轮界面看到的两份快照一致。任一查询先行更新时，不用旧标题显示新证据。
  const read =
    interactive && query.chapter && report.kind === "visible" ? currentReviewPair(client, route) : null;
  const pair = read?.metadata === chapter && read.content === query.chapter ? read : null;
  const current = !!pair;
  const pending = query.isPending || !interactive;
  const controls = bindDecisions(bound, pair, slot);
  const managed =
    controls.action.kind === "refresh" ||
    controls.action.kind === "continue" ||
    controls.state.kind === "checking" ||
    controls.state.kind === "checking_result" ||
    controls.state.kind === "sending" ||
    controls.state.kind === "refreshing";
  const problem = pending
    ? null
    : query.isError
      ? presentApiError(query.error).message
      : markdown === null || (!current && report.kind === "visible")
        ? managed
          ? "正式正文与当前报告尚未核对，暂供查看。"
          : "正文和审核报告可能来自不同版本，请刷新。"
        : null;
  const retry =
    !managed &&
    interactive &&
    !pending &&
    (problem || (report.kind === "unavailable" && report.reason !== "version_changed"))
      ? () => {
          void client.refetchQueries(
            { queryKey: qk.chapterRoot(route.chapterId), type: "active" },
            { cancelRefetch: false }
          );
        }
      : null;
  return {
    report,
    controls,
    markdown,
    gitRef: chapter.git_ref,
    revision: chapter.revision,
    pending,
    problem,
    current,
    retry
  };
}
