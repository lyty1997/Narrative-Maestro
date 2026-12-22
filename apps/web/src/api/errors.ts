/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把结构化 API 错误保守映射为 zh-CN 展示模型，并提供无副作用的文案格式化。
 */

import { ErrorCodeSchema, UuidSchema, type ErrorCode, type ErrorParams } from "@narrative-maestro/shared";

export const ERROR_MESSAGES = {
  "request.validation_failed": "请求内容有误，请检查后重试。",
  "request.body_too_large": "提交内容过大，最大允许 {max_bytes} 字节。",
  "request.accept_header_required": "当前请求未声明所需的流式响应格式。",
  "request.invalid_cursor": "列表状态已失效，请刷新后重试。",
  "request.idempotency_required": "无法确认本次操作身份，请重新发起。",
  "request.rate_limit_exceeded": "请求过于频繁，请稍后再试。",
  "request.invalid_idempotency_key": "本次操作身份无效，请重新发起。",
  "request.idempotency_in_progress": "相同操作仍在处理中，请先等待结果。",
  "request.idempotency_conflict": "本次操作身份已被用于不同内容，请重新发起。",
  "auth.session_expired": "登录状态已失效，请重新登录。",
  "auth.session_already_active": "当前浏览器已有登录会话，如需切换请先退出。",
  "auth.csrf_invalid": "安全校验已失效，请刷新后重试。",
  "auth.dev_provider_disabled": "当前环境未启用开发登录。",
  "cli.grant_invalid": "外部助手尚未获得授权或授权已失效，请重新配对。",
  "cli.scope_denied": "本次没有允许外部助手进行这项操作，请核对授权范围。",
  "cli.resource_not_found": "找不到所选内容，或当前账号已无法查看。",
  "cli.basis_changed": "原稿或所选材料已经变化，请重新核对后授权。",
  "cli.pair_used": "这个配对码已用过，请重新打开本机工具获取新码。",
  "cli.handoff_changed": "这本书的授权已变化，请重新核对。",
  "project.not_found": "项目不存在或已不可访问。",
  "project.title_conflict": "已有同名项目，请修改标题。",
  "project.invalid_transition": "项目当前阶段不允许执行此操作。",
  "project.minimum_structure_missing": "项目尚缺少进入下一阶段所需的内容。",
  "director.writing_not_found": "找不到这份候选稿，或你已无法查看它。",
  "director.turn_in_progress": "当前对话仍有回复正在生成，请稍候。",
  "director.proposal_stale": "原稿或选中的文字有变化。这次没有改稿，请重新对比。",
  "director.turn_superseded": "本次回复已被更新的对话状态取代，请刷新查看。",
  "director.message_id_conflict": "消息身份发生冲突，请刷新后重新发起。",
  "director.side_thread_anchor_not_found": "无法找到这条旁路对话的起点。",
  "director.side_thread_not_found": "旁路对话已失效或不可访问。",
  "director.side_thread_already_open": "当前已有一条旁路对话，请先处理它。",
  "director.side_thread_id_conflict": "旁路对话身份发生冲突，请重新创建。",
  "director.side_thread_turn_in_progress": "旁路对话仍有回复正在生成，请稍候。",
  "director.side_thread_message_id_conflict": "旁路消息身份发生冲突，请刷新后重试。",
  "director.side_thread_limit_reached": "旁路对话已达到使用上限，请关闭后新建。",
  "template.not_found": "所选模板不存在或已不可用。",
  "outline.not_found": "找不到这段大纲，或你已无法查看它。",
  "outline.revision_conflict": "这段大纲在别处改过，请先查看最新内容。",
  "outline.order_conflict": "大纲顺序有变化，请刷新后重新选择位置。",
  "outline.has_children": "这段大纲下还有其他段落，请先删除里面的段落。",
  "rule.not_found": "创作规则不存在或已不可访问。",
  "rule.chapter_conflict": "该章节号已经存在创作规则。",
  "rule.revision_conflict": "创作规则已被更新，请先查看服务端版本。",
  "volume.not_found": "所选分卷不存在或已不可访问。",
  "chapter.not_found": "章节不存在或已不可访问。",
  "chapter.number_conflict": "该项目中已经存在相同章节号。",
  "chapter.revision_conflict": "章节已被更新，请先查看最新版本。",
  "chapter.draft_revision_conflict": "草稿已在其他位置更新，请先比较两个版本。",
  "chapter.draft_base_conflict": "草稿所依据的章节版本未知或已变化，请比较后再选择。",
  "chapter.git_ref_conflict": "章节版本基线已变化，请先查看最新版本与差异。",
  "chapter.invalid_transition": "章节当前状态不允许执行此操作。",
  "chapter.streaming_locked": "章节正在生成中，暂时不能重复开始。",
  "chapter.edit_not_allowed": "章节当前状态不允许编辑正文。",
  "review.git_ref_mismatch": "审核所依据的章节版本已变化，请刷新后重试。",
  "review.auto_request_not_found": "自动审核请求不存在或已不可访问。",
  "review.intent_requires_review": "创作意图或规则已变化，请重新提交审核。",
  "review.report_not_found": "审核报告不存在或已不可用。",
  "review.report_stale": "审核报告已过期，请刷新章节与最新报告。",
  "content_safety.blocked": "内容未通过安全检查，请修改当前正文后再提交。",
  "content_safety.revert_blocked": "目标历史版本未通过安全检查，请改选版本或重新编辑正文。",
  "quota.daily_token_limit_reached": "今日可用额度已达上限，暂时不能开始新的生成任务。",
  "quota.project_monthly_cost_limit_reached": "项目本月可用额度已达上限，暂时不能开始新的生成任务。",
  "llm.gateway_circuit_tripped": "生成服务暂时不可用，请稍后再试。",
  "gitea.unavailable": "版本存储服务暂时不可用，请稍后再试。",
  "gitea.version_not_found": "指定的历史版本不存在或已不可访问。",
  "system.dependency_unavailable": "依赖服务暂时不可用，请稍后再试。",
  "system.unknown": "发生未预期错误，请稍后重试或联系维护者。"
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

function formatParameter(value: ErrorParams[string] | undefined): string {
  if (value === undefined) return "未知";
  if (value === null) return "无";
  if (typeof value === "boolean") return value ? "是" : "否";
  const formatted = String(value);
  return formatted.length <= 80 ? formatted : `${formatted.slice(0, 77)}…`;
}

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
    if (params["reason"] === "changed") return "草稿所依据的章节版本已变化，请与当前正文比较后再选择。";
  }
  const template = ERROR_MESSAGES[errorCode];
  return template.replaceAll(/\{([a-z][a-z0-9_]*)\}/gu, (_placeholder, name: string) =>
    formatParameter(Object.hasOwn(params, name) ? params[name] : undefined)
  );
}

/** 只替换常量模板中的命名占位符；不会解释 HTML，也不会读取环境状态。 */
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
