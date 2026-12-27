/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按共享章节合同与当前路由生成只读的自动审核状态。
 */

import {
  ChapterResourceSchema,
  type AutoReviewSource,
  type ErrorCode,
  type ErrorParams
} from "@narrative-maestro/shared";

const SOURCE_LABELS = {
  writer_generated: "章节生成",
  author_publish: "保存正式版",
  chapter_revert: "恢复旧版"
} as const satisfies Record<AutoReviewSource, string>;

interface ReviewRequest {
  readonly canStartReview: false;
  readonly requestId: string;
  readonly source: AutoReviewSource;
  readonly sourceLabel: string;
}

export type ActiveAutoReview =
  | (ReviewRequest & { readonly kind: "queued" })
  | (ReviewRequest & { readonly kind: "running" | "retrying"; readonly taskId: string });

export type AutoReviewState =
  | { readonly kind: "invalid" | "hidden" | "legacy_unresolved"; readonly canStartReview: false }
  | ActiveAutoReview
  | (ReviewRequest & {
      readonly kind: "failed";
      readonly taskId: string;
      readonly errorCode: ErrorCode;
      readonly params: ErrorParams;
    });

const INVALID = Object.freeze({ kind: "invalid", canStartReview: false } as const);

/** 只投影自动审核字段。路由继续持有授权读取的原章，不从展示模型反推访问权限。 */
export function toAutoReviewState(
  route: { readonly chapterId: string; readonly projectId: string },
  value: unknown
): AutoReviewState {
  const parsed = ChapterResourceSchema.safeParse(value);
  if (!parsed.success) return INVALID;
  const chapter = parsed.data;
  if (chapter.id.toLowerCase() !== route.chapterId || chapter.project_id.toLowerCase() !== route.projectId)
    return INVALID;
  if (chapter.status !== "REVIEWING") {
    return Object.hasOwn(chapter, "auto_review")
      ? INVALID
      : Object.freeze({ kind: "hidden", canStartReview: false } as const);
  }
  const review = chapter.auto_review;
  if (!review) return INVALID;
  if (review.status === "legacy_unresolved")
    return Object.freeze({ kind: "legacy_unresolved", canStartReview: false } as const);

  const request: ReviewRequest = {
    canStartReview: false,
    requestId: review.request_id.toLowerCase(),
    source: review.source,
    sourceLabel: SOURCE_LABELS[review.source]
  };
  switch (review.status) {
    case "queued":
      return Object.freeze({ ...request, kind: review.status });
    case "running":
    case "retrying":
      return Object.freeze({ ...request, kind: review.status, taskId: review.task_id.toLowerCase() });
    case "failed":
      return Object.freeze({
        ...request,
        kind: review.status,
        taskId: review.task_id.toLowerCase(),
        errorCode: review.error_code,
        params: Object.freeze(review.params)
      });
  }
}
