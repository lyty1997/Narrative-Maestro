/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义通用页面状态的判别联合，并在组件边界把畸形输入收敛为零动作安全错误态。
 */

import { UNKNOWN_ERROR_PRESENTATION, presentApiError, type ErrorPresentation } from "../api/errors.ts";

export type AppStateActionIntent = "primary" | "secondary" | "danger";

export interface AppStateAction {
  readonly kind: "action";
  readonly id: string;
  readonly label: string;
  readonly intent: AppStateActionIntent;
  readonly onSelect: () => void;
}

export interface AppLoadingStateModel {
  readonly kind: "loading";
  readonly title: string;
  readonly description: string;
  readonly skeletonRows: 2 | 3 | 4;
}

export interface AppEmptyStateModel {
  readonly kind: "empty";
  readonly title: string;
  readonly description: string;
  readonly actions: readonly AppStateAction[];
}

export interface AppErrorStateModel {
  readonly kind: "error";
  readonly title: string;
  readonly error: unknown;
  readonly actions: readonly AppStateAction[];
}

export interface AppUnauthorizedStateModel {
  readonly kind: "unauthorized";
  readonly title: string;
  readonly description: string;
  readonly actions: readonly AppStateAction[];
}

export interface AppNotFoundStateModel {
  readonly kind: "not_found";
  readonly title: string;
  readonly description: string;
  readonly actions: readonly AppStateAction[];
}

export type AppStateModel =
  | AppLoadingStateModel
  | AppEmptyStateModel
  | AppErrorStateModel
  | AppUnauthorizedStateModel
  | AppNotFoundStateModel;

export interface NormalizedAppErrorStateModel {
  readonly kind: "error";
  readonly title: string;
  readonly presentation: ErrorPresentation;
  readonly actions: readonly AppStateAction[];
}

export type NormalizedAppStateModel =
  | AppLoadingStateModel
  | AppEmptyStateModel
  | NormalizedAppErrorStateModel
  | AppUnauthorizedStateModel
  | AppNotFoundStateModel;

const NORMALIZED_APP_STATE_MODELS = new WeakSet<object>();
const EMPTY_APP_STATE_ACTIONS: readonly AppStateAction[] = Object.freeze([]);

/** WeakSet 作为模块私有验证凭证；冻结快照可幂等穿过组合组件，外部同形 object 仍按 raw 输入重新校验。 */
function registerNormalizedAppState<T extends NormalizedAppStateModel>(model: T): T {
  const snapshot = Object.freeze(model);
  NORMALIZED_APP_STATE_MODELS.add(snapshot);
  return snapshot;
}

function isRegisteredNormalizedAppState(model: object): model is NormalizedAppStateModel {
  return NORMALIZED_APP_STATE_MODELS.has(model);
}

const SAFE_FALLBACK_STATE: NormalizedAppErrorStateModel = registerNormalizedAppState({
  kind: "error",
  title: "暂时无法显示当前状态",
  presentation: UNKNOWN_ERROR_PRESENTATION,
  actions: EMPTY_APP_STATE_ACTIONS
});

export function getSafeFallbackAppState(): NormalizedAppErrorStateModel {
  return SAFE_FALLBACK_STATE;
}

function isBoundedText(value: unknown, maximumLength: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maximumLength;
}

function isActionCallback(value: unknown): value is () => void {
  return typeof value === "function";
}

export function normalizeExplicitActions(value: unknown): readonly AppStateAction[] | null {
  if (!Array.isArray(value) || value.length > 3) return null;

  const normalized: AppStateAction[] = [];
  const seenIds = new Set<string>();
  for (const candidate of value) {
    if (typeof candidate !== "object" || candidate === null) return null;
    try {
      const kind: unknown = Reflect.get(candidate, "kind");
      const id: unknown = Reflect.get(candidate, "id");
      const label: unknown = Reflect.get(candidate, "label");
      const intent: unknown = Reflect.get(candidate, "intent");
      const onSelect: unknown = Reflect.get(candidate, "onSelect");
      if (
        kind !== "action" ||
        !isBoundedText(id, 80) ||
        !isBoundedText(label, 60) ||
        (intent !== "primary" && intent !== "secondary" && intent !== "danger") ||
        !isActionCallback(onSelect) ||
        seenIds.has(id)
      ) {
        return null;
      }
      seenIds.add(id);
      normalized.push(Object.freeze({ kind, id, label, intent, onSelect }));
    } catch {
      return null;
    }
  }
  return Object.freeze(normalized);
}

/** 任何未知 kind、缺字段或畸形 action 都丢弃为无按钮 fallback，禁止组件默认猜动作。 */
export function normalizeAppStateModel(model: unknown): NormalizedAppStateModel {
  if (typeof model !== "object" || model === null) return SAFE_FALLBACK_STATE;
  if (isRegisteredNormalizedAppState(model)) return model;

  try {
    const kind: unknown = Reflect.get(model, "kind");
    const title: unknown = Reflect.get(model, "title");
    if (!isBoundedText(title, 120)) return SAFE_FALLBACK_STATE;

    if (kind === "loading") {
      const description: unknown = Reflect.get(model, "description");
      const skeletonRows: unknown = Reflect.get(model, "skeletonRows");
      if (
        !isBoundedText(description, 400) ||
        (skeletonRows !== 2 && skeletonRows !== 3 && skeletonRows !== 4)
      ) {
        return SAFE_FALLBACK_STATE;
      }
      return registerNormalizedAppState({ kind, title, description, skeletonRows });
    }

    if (kind === "empty" || kind === "unauthorized" || kind === "not_found") {
      const description: unknown = Reflect.get(model, "description");
      const rawActions: unknown = Reflect.get(model, "actions");
      const actions = normalizeExplicitActions(rawActions);
      if (!isBoundedText(description, 400) || actions === null) return SAFE_FALLBACK_STATE;
      return registerNormalizedAppState({ kind, title, description, actions });
    }

    if (kind === "error") {
      const rawActions: unknown = Reflect.get(model, "actions");
      const rawError: unknown = Reflect.get(model, "error");
      const actions = normalizeExplicitActions(rawActions);
      if (actions === null) return SAFE_FALLBACK_STATE;
      return registerNormalizedAppState({
        kind,
        title,
        // presentation 是唯一可消费快照；不把 getter-backed raw error 带过验证边界。
        presentation: presentApiError(rawError),
        actions
      });
    }
  } catch {
    return SAFE_FALLBACK_STATE;
  }

  return SAFE_FALLBACK_STATE;
}
