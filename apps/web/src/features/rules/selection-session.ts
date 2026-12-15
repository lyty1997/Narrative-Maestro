/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：协调单个 Rule 的编辑与 reload-only 冲突，约束权威列表身份。
 */

import type { RuleResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";

import { equalOperationJson } from "../../api/operation-utils.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import {
  createRuleConflictController,
  type RuleConflictController,
  type RuleConflictState
} from "./conflict-controller.ts";
import {
  createRulePatchController,
  type RulePatchController,
  type RulePatchDependencies,
  type RulePatchState
} from "./patch-controller.ts";

class RuleAuthorityIntegrityError extends Error {}

export interface RuleSelectionSnapshot {
  readonly patchController: RulePatchController;
  readonly conflictController: RuleConflictController;
  readonly patch: RulePatchState;
  readonly conflict: RuleConflictState;
  readonly ownerVersion: number;
  readonly patchBlocked: boolean;
  readonly authorityChanged: boolean;
  readonly error: unknown;
}
export interface RuleSelectionSession {
  readonly ruleId: string;
  readonly getSnapshot: () => RuleSelectionSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly isClean: () => boolean;
  readonly canWrite: () => boolean;
  readonly canEvict: () => boolean;
  readonly sync: (freshlyRead?: boolean) => void;
  readonly reloadAuthoritative: () => void;
  readonly dispose: () => void;
}

export function createRuleSelectionSession(
  initial: Readonly<RuleResource>,
  client: QueryClient,
  authority: () => Readonly<RuleResource> | undefined,
  dependencies: RulePatchDependencies = {}
): RuleSelectionSession {
  const projectId = initial.project_id;
  const ruleId = initial.id;
  let patch = createRulePatchController(projectId, initial, client, dependencies);
  const initialState = patch.getSnapshot();
  if (initialState.kind !== "editing") throw new Error("新建 Rule 编辑状态非法");
  let conflict = createRuleConflictController(initialState.base);
  let generation = 0;
  let ownerVersion = 0;
  let allowOlderList = false;
  let error: unknown = null;
  let disposed = false;
  let stopPatch = (): void => undefined;
  let stopConflict = (): void => undefined;
  const listeners = new Set<() => void>();

  function owns(): boolean {
    return !disposed && error === null && !isRetiredSessionQueryClient(client);
  }
  function current(): Readonly<RuleResource> | undefined {
    const found = authority();
    return found?.id === ruleId && found.project_id === projectId ? found : undefined;
  }
  function base(): Readonly<RuleResource> {
    const state = patch.getSnapshot();
    return state.kind === "editing" ? state.base : state.attempt.base;
  }
  function authorityMatches(): boolean {
    const found = current();
    if (found === undefined) return false;
    const snapshot = base();
    if (found.volume_id !== snapshot.volume_id || found.chapter_number !== snapshot.chapter_number)
      return false;
    if (found.revision === snapshot.revision) return equalOperationJson(found, snapshot);
    return allowOlderList && found.revision < snapshot.revision;
  }
  function canWrite(): boolean {
    const state = conflict.getSnapshot();
    return owns() && state.kind === "editable" && state.generation === generation && authorityMatches();
  }
  function canRead(): boolean {
    const state = conflict.getSnapshot();
    return owns() && state.kind === "editable" && state.generation === generation;
  }
  function wrapPatch(owner: RulePatchController): RulePatchController {
    const valid = (): boolean => patch === owner && canWrite();
    return {
      getSnapshot: owner.getSnapshot,
      subscribe: owner.subscribe,
      setForm(form) {
        if (valid() && owner.getSnapshot().kind === "editing") owner.setForm(form);
      },
      submit: () => (valid() ? owner.submit() : Promise.resolve(undefined)),
      checkAgain: () => (patch === owner && canRead() ? owner.checkAgain() : Promise.resolve(undefined)),
      retryAfterReview: () => (valid() ? owner.retryAfterReview() : Promise.resolve(undefined)),
      dispose: () => undefined
    };
  }
  function wrapConflict(owner: RuleConflictController): RuleConflictController {
    const valid = (): boolean => !disposed && conflict === owner && !isRetiredSessionQueryClient(client);
    return {
      getSnapshot: owner.getSnapshot,
      subscribe: owner.subscribe,
      raise: (version, input) => {
        if (valid()) owner.raise(version, input);
      },
      dismiss: (version, dialogVersion) => {
        if (valid()) owner.dismiss(version, dialogVersion);
      },
      open: () => {
        if (valid()) owner.open();
      },
      loadCurrent: (version, dialogVersion) => {
        if (valid() && current() !== undefined) owner.loadCurrent(version, dialogVersion);
      },
      dispose: () => undefined
    };
  }
  let patchController = wrapPatch(patch);
  let conflictController = wrapConflict(conflict);
  let snapshot: RuleSelectionSnapshot;
  function publish(): void {
    snapshot = Object.freeze({
      patchController,
      conflictController,
      patch: patch.getSnapshot(),
      conflict: conflict.getSnapshot(),
      ownerVersion,
      patchBlocked: !canWrite(),
      authorityChanged: current() !== undefined && !authorityMatches(),
      error
    });
    for (const listener of [...listeners]) listener();
  }
  function bindPatch(): void {
    const owner = patch;
    const operationGeneration = generation;
    stopPatch = owner.subscribe(() => {
      if (disposed || patch !== owner) return;
      const state = owner.getSnapshot();
      if (state.kind === "succeeded") {
        sync();
        return;
      }
      if (state.kind === "conflict")
        conflict.raise(operationGeneration, { attempt: state.attempt, current: state.current });
      publish();
    });
  }
  function replacePatch(rule: RuleResource, nextGeneration: number): void {
    let next: RulePatchController;
    try {
      next = createRulePatchController(projectId, rule, client, dependencies);
    } catch (failure: unknown) {
      error = failure;
      return;
    }
    stopPatch();
    patch.dispose();
    patch = next;
    generation = nextGeneration;
    ownerVersion += 1;
    patchController = wrapPatch(patch);
    conflictController = wrapConflict(conflict);
    bindPatch();
  }
  function bindConflict(): void {
    const owner = conflict;
    stopConflict = owner.subscribe(() => {
      if (disposed || conflict !== owner) return;
      const state = owner.getSnapshot();
      if (state.kind === "editable" && state.generation !== generation) {
        allowOlderList = true;
        replacePatch(state.rule, state.generation);
      }
      publish();
    });
  }
  function reset(rule: Readonly<RuleResource>, source: "manual" | "write"): void {
    let nextPatch: RulePatchController | undefined;
    let nextConflict: RuleConflictController | undefined;
    try {
      nextPatch = createRulePatchController(projectId, rule, client, dependencies);
      const nextState = nextPatch.getSnapshot();
      if (nextState.kind !== "editing") throw new Error("刷新后 Rule 状态非法");
      nextConflict = createRuleConflictController(nextState.base);
    } catch (failure: unknown) {
      nextPatch?.dispose();
      nextConflict?.dispose();
      error = failure;
      publish();
      return;
    }
    stopPatch();
    stopConflict();
    patch.dispose();
    conflict.dispose();
    patch = nextPatch;
    conflict = nextConflict;
    generation = 0;
    allowOlderList = source === "manual";
    ownerVersion += 1;
    patchController = wrapPatch(patch);
    conflictController = wrapConflict(conflict);
    bindPatch();
    bindConflict();
    publish();
  }
  function sync(freshlyRead = false): void {
    if (disposed || isRetiredSessionQueryClient(client)) return;
    const found = current();
    const state = patch.getSnapshot();
    // 取得成功回执后，同版列表必须与回执逐字段一致。旧基线不能证明新版本的内容。
    const snapshot = state.kind === "succeeded" ? state.rule : base();
    if (error !== null) {
      // 只对权威数据完整性错误开放恢复，且必须由用户触发一次新读取来重新证明原始基线。
      if (
        !(error instanceof RuleAuthorityIntegrityError) ||
        !freshlyRead ||
        found?.volume_id !== snapshot.volume_id ||
        found.chapter_number !== snapshot.chapter_number ||
        found.revision < snapshot.revision ||
        (found.revision === snapshot.revision && !equalOperationJson(found, snapshot))
      )
        return;
      error = null;
    }
    if (
      found !== undefined &&
      (found.volume_id !== snapshot.volume_id ||
        found.chapter_number !== snapshot.chapter_number ||
        (found.revision === snapshot.revision && !equalOperationJson(found, snapshot)) ||
        (found.revision < snapshot.revision && !allowOlderList))
    ) {
      error = new RuleAuthorityIntegrityError("Rule 权威身份或 revision 不一致");
      publish();
      return;
    }
    if (
      found !== undefined &&
      state.kind === "succeeded" &&
      (state.refreshError === null || freshlyRead) &&
      found.revision >= state.rule.revision &&
      conflict.getSnapshot().kind === "editable"
    ) {
      reset(found, "write");
      return;
    }
    publish();
  }
  function isClean(): boolean {
    const state = patch.getSnapshot();
    return (
      error === null &&
      state.kind === "editing" &&
      state.error === null &&
      conflict.getSnapshot().kind === "editable" &&
      equalOperationJson(state.form, state.original)
    );
  }
  bindPatch();
  bindConflict();
  publish();
  return {
    ruleId,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isClean,
    canWrite,
    canEvict() {
      // 手工加载只更新这条规则的编辑基线。单个筛选追上后，其他筛选仍可能持有旧行。
      return isClean() && !allowOlderList;
    },
    sync,
    reloadAuthoritative() {
      const found = current();
      if (
        owns() &&
        found !== undefined &&
        found.revision > base().revision &&
        found.volume_id === base().volume_id &&
        found.chapter_number === base().chapter_number &&
        patch.getSnapshot().kind === "editing" &&
        conflict.getSnapshot().kind === "editable"
      )
        reset(found, "manual");
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopPatch();
      stopConflict();
      patch.dispose();
      conflict.dispose();
      listeners.clear();
    }
  };
}
