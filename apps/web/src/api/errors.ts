/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把结构化 API 错误保守映射为 zh-CN 展示模型，并提供无副作用的文案格式化。
 */

import { ErrorCodeSchema, UuidSchema, type ErrorCode, type ErrorParams } from "@narrative-maestro/shared";

export const ERROR_MESSAGES = {
  "request.validation_failed": "请检查填写的内容后再试。",
  "request.body_too_large": "提交内容过大，请缩短后再试。",
  "request.accept_header_required": "暂时无法显示实时进度，请刷新页面后重试。",
  "request.invalid_cursor": "列表有变化，请刷新后重试。",
  "request.idempotency_required": "未能确认这次操作，请核对结果后再试。",
  "request.rate_limit_exceeded": "请求过于频繁，请稍后再试。",
  "request.invalid_idempotency_key": "这次操作已失效，请重新尝试。",
  "request.idempotency_in_progress": "上一次操作还在处理中，请稍候。",
  "request.idempotency_conflict": "提交的内容与上次不同，请检查上次的结果再试。",
  "auth.session_expired": "登录状态已失效，请重新登录。",
  "auth.session_already_active": "此浏览器已登录。要切换账号，请先退出。",
  "auth.csrf_invalid": "页面已过期，请刷新后重试。",
  "auth.dev_provider_disabled": "暂时无法使用试用账号登录。",
  "auth.invite_invalid": "无法完成注册。请核对邮箱和邀请码。",
  "auth.author_setup_unavailable": "当前账号无法管理设置码。",
  "auth.author_setup_changed": "账号或设置码状态已变化，请刷新后核对。",
  "cli.grant_invalid": "外部助手尚未获得授权或授权已失效，请在「外部助手」中核对作品授权。",
  "cli.scope_denied": "助手没有这项权限，请在「外部助手」中查看授权。",
  "cli.resource_not_found": "找不到所选内容，或当前账号已无法查看。",
  "cli.basis_changed": "原稿或所选材料已经变化，请重新核对后授权。",
  "cli.pair_used": "这个作品分享码已用过，请向外部助手要一个新码再试。",
  "cli.handoff_changed": "这本书的授权已变化，请重新核对。",
  "project.not_found": "这本书已不存在，或你暂时无法查看。",
  "project.title_conflict": "已有同名作品，请换个书名。",
  "project.invalid_transition": "暂时无法进入下一阶段，请刷新查看创作进度。",
  "project.minimum_structure_missing": "还需要补充一些创作内容，才能进入下一阶段。",
  "director.writing_not_found": "找不到这份候选稿，或你已无法查看它。",
  "director.turn_in_progress": "当前对话仍有回复正在生成，请稍候。",
  "director.proposal_stale": "原稿或选中的文字有变化。这次没有改稿，请重新对比。",
  "director.turn_superseded": "对话中已有新消息，请刷新查看。",
  "director.message_id_conflict": "这条消息与之前发送的内容不一致，请刷新对话后再试。",
  "director.side_thread_anchor_not_found": "找不到开始这段讨论的那条消息。",
  "director.side_thread_not_found": "这段讨论已结束或无法查看。",
  "director.side_thread_already_open": "已有一段讨论正在进行，请先结束它。",
  "director.side_thread_id_conflict": "暂时无法继续这段讨论，请重新开始。",
  "director.side_thread_turn_in_progress": "助手正在回复，请稍候。",
  "director.side_thread_message_id_conflict": "这条消息和之前的内容不一致，请刷新对话后再试。",
  "director.side_thread_limit_reached": "这段讨论已达到长度上限，请另开一段。",
  "template.not_found": "所选模板不存在或已不可用。",
  "outline.not_found": "找不到这段大纲，或你已无法查看它。",
  "outline.revision_conflict": "这段大纲在别处改过，请先查看最新内容。",
  "outline.order_conflict": "大纲顺序有变化，请刷新后重新选择位置。",
  "outline.has_children": "这段大纲下还有其他段落，请先删除里面的段落。",
  "rule.not_found": "找不到这份章节安排，或你已无法查看它。",
  "rule.chapter_conflict": "这一章已有安排，可以直接打开修改。",
  "rule.revision_conflict": "本章安排在别处改过，请先查看最新内容。",
  "volume.not_found": "所选分卷不存在或已不可访问。",
  "chapter.not_found": "章节不存在或已不可访问。",
  "chapter.number_conflict": "这本书已有同号章节，请换一个章节号。",
  "chapter.revision_conflict": "章节已被更新，请先查看最新版本。",
  "chapter.draft_revision_conflict": "草稿已在其他位置更新，请先比较两个版本。",
  "chapter.draft_base_conflict": "这份草稿可能从旧版开始写。请对比版本，再选择要保留的正文。",
  "chapter.git_ref_conflict": "正式版有变化，请先对比两个版本。",
  "chapter.invalid_transition": "本章暂时无法完成这项操作，请查看最新进度。",
  "chapter.streaming_locked": "章节正在生成中，暂时不能重复开始。",
  "chapter.edit_not_allowed": "这一章暂时只能阅读。",
  "review.git_ref_mismatch": "送审后章节有变化，请查看最新版本。",
  "review.auto_request_not_found": "暂时找不到这次审核记录。",
  "review.intent_requires_review": "创作意图或本章安排有变化，请重新提交审核。",
  "review.report_not_found": "审核报告不存在或已不可用。",
  "review.report_stale": "审核报告已过期，请刷新章节与最新报告。",
  "content_safety.blocked": "内容未通过安全检查，请修改当前正文后再提交。",
  "content_safety.revert_blocked": "这版正文未通过安全检查，请选择其他版本或修改正文。",
  "quota.daily_token_limit_reached": "今日可用额度已达上限，暂时不能开始新的生成任务。",
  "quota.project_monthly_cost_limit_reached": "这本书本月的额度已用完，暂时无法生成新内容。",
  "llm.gateway_circuit_tripped": "生成服务暂时不可用，请稍后再试。",
  "gitea.unavailable": "暂时无法访问作品版本，请稍后再试。",
  "gitea.version_not_found": "指定的历史版本不存在或已不可访问。",
  "system.dependency_unavailable": "服务暂时不可用，请稍后再试。",
  "system.unknown": "暂时无法完成操作，请稍后再试。"
} as const satisfies Readonly<Record<ErrorCode, string>>;

export type ErrorReferenceKind = "request" | "trace";

export interface ErrorReferencePresentation {
  readonly kind: ErrorReferenceKind;
  readonly label: string;
  readonly shortId: string;
}

export interface KnownApiErrorPresentation {
  readonly kind: "api_error";
  readonly errorCode: ErrorCode;
  readonly message: string;
  readonly httpStatus: number;
  readonly references: readonly [ErrorReferencePresentation, ErrorReferencePresentation];
}

export interface UnknownErrorPresentation {
  readonly kind: "unknown_error";
  readonly errorCode: "system.unknown";
  readonly message: string;
  readonly references: readonly [];
}

export type ErrorPresentation = KnownApiErrorPresentation | UnknownErrorPresentation;

export function missingProjectError(error: unknown): KnownApiErrorPresentation | null {
  const presentation = presentApiError(error);
  return presentation.kind === "api_error" &&
    presentation.httpStatus === 404 &&
    presentation.errorCode === "project.not_found"
    ? presentation
    : null;
}

const UNKNOWN_ERROR_REFERENCES: readonly [] = Object.freeze([]);

export const UNKNOWN_ERROR_PRESENTATION: UnknownErrorPresentation = Object.freeze<UnknownErrorPresentation>({
  kind: "unknown_error",
  errorCode: "system.unknown",
  message: ERROR_MESSAGES["system.unknown"],
  references: UNKNOWN_ERROR_REFERENCES
});

function isErrorParameterValue(value: unknown): value is ErrorParams[string] {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/** unknown 边界只读取一次 own enumerable 参数，后续校验与格式化共用不可变数据快照。 */
function snapshotErrorParams(value: unknown): ErrorParams | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;

  try {
    const snapshot: Record<string, ErrorParams[string]> = {};
    for (const key of Object.keys(value)) {
      const item: unknown = Reflect.get(value, key);
      if (!isErrorParameterValue(item)) return null;
      Object.defineProperty(snapshot, key, {
        enumerable: true,
        value: item
      });
    }
    return Object.freeze(snapshot);
  } catch {
    return null;
  }
}

function formatErrorMessageFromSnapshot(errorCode: ErrorCode, params: ErrorParams): string {
  if (errorCode === "chapter.draft_base_conflict") {
    if (params["reason"] === "unknown") return "无法确认草稿来自哪一版，请与当前正文比较后再选择。";
    if (params["reason"] === "changed") return "正式版已变化，请和草稿对比后再选择要保留的正文。";
  }
  const message = ERROR_MESSAGES[errorCode];
  if (errorCode === "request.body_too_large" && Object.hasOwn(params, "max_bytes")) {
    const bytes = params["max_bytes"];
    if (typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes > 0) {
      const kb = bytes / 1024;
      const size = kb % 1024 === 0 ? `${kb / 1024} MB` : Number.isInteger(kb) ? `${kb} KB` : `${bytes} 字节`;
      return `${message}每次最多提交 ${size}。`;
    }
  }
  return message;
}

/** 只在常量文案中补充已验证的提示，不直接展示服务端返回的文字。 */
export function formatErrorMessage(errorCode: ErrorCode, params: ErrorParams = {}): string {
  return formatErrorMessageFromSnapshot(errorCode, snapshotErrorParams(params) ?? {});
}

/** UUID 的头部便于按时间定位，尾部用于区分同一时段请求；中段不占用界面宽度。 */
export function shortenErrorReference(reference: string): string {
  return `${reference.slice(0, 8)}…${reference.slice(-4)}`;
}

/**
 * 接收 catch 边界的 unknown，结构不完整时不展示原始 message、params 或伪造的关联编号。
 * 这里刻意采用结构校验而不依赖 ApiError 的模块实例身份，以兼容跨 realm 错误对象。
 */
export function presentApiError(error: unknown): ErrorPresentation {
  if (typeof error !== "object" || error === null) return UNKNOWN_ERROR_PRESENTATION;

  try {
    const rawErrorCode: unknown = Reflect.get(error, "errorCode");
    const rawRequestId: unknown = Reflect.get(error, "requestId");
    const rawTraceId: unknown = Reflect.get(error, "traceId");
    const httpStatus: unknown = Reflect.get(error, "httpStatus");
    const rawParams: unknown = Reflect.get(error, "params");
    const errorCodeResult = ErrorCodeSchema.safeParse(rawErrorCode);
    const requestIdResult = UuidSchema.safeParse(rawRequestId);
    const traceIdResult = UuidSchema.safeParse(rawTraceId);
    const params = snapshotErrorParams(rawParams);

    if (
      !errorCodeResult.success ||
      !requestIdResult.success ||
      !traceIdResult.success ||
      !Number.isInteger(httpStatus) ||
      typeof httpStatus !== "number" ||
      httpStatus < 100 ||
      httpStatus > 599 ||
      params === null
    ) {
      return UNKNOWN_ERROR_PRESENTATION;
    }

    const references: readonly [ErrorReferencePresentation, ErrorReferencePresentation] = Object.freeze([
      Object.freeze({
        kind: "request",
        label: "请求编号",
        shortId: shortenErrorReference(requestIdResult.data)
      }),
      Object.freeze({
        kind: "trace",
        label: "追踪编号",
        shortId: shortenErrorReference(traceIdResult.data)
      })
    ]);
    return Object.freeze({
      kind: "api_error",
      errorCode: errorCodeResult.data,
      message: formatErrorMessageFromSnapshot(errorCodeResult.data, params),
      httpStatus,
      references
    });
  } catch {
    return UNKNOWN_ERROR_PRESENTATION;
  }
}
