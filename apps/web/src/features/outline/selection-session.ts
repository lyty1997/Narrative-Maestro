/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：协调单个大纲节点的编辑、删除与冲突操作，保留未结算身份。
 */

import type { OutlineNodeResource, OutlineTreeNodeResource } from "@narrative-maestro/shared";
import type { QueryClient } from "@tanstack/react-query";

import { qk } from "../../api/query-keys.ts";
import { isRetiredSessionQueryClient } from "../../api/session-query-client.ts";
import {
  createOutlineConflictController,
  type OutlineConflictController,
  type OutlineConflictState
} from "./conflict-controller.ts";
import {
  createOutlineDeleteController,
  type OutlineDeleteController,
  type OutlineDeleteDependencies,
  type OutlineDeleteState
} from "./delete-controller.ts";
import {
  createOutlinePatchController,
  type OutlinePatchController,
  type OutlinePatchDependencies,
  type OutlinePatchState
} from "./patch-controller.ts";
import { cachedOutlineTree, findOutlineTreeNode } from "./tree-refresh.ts";
import { equalOutlineJson } from "./operation-utils.ts";
import { outlineNodeFields } from "./patch-draft.ts";

export interface OutlineSelectionSnapshot {
  readonly patchController: OutlinePatchController;
  readonly deleteController: OutlineDeleteController;
  readonly conflictController: OutlineConflictController;
  readonly patch: OutlinePatchState;
  readonly deletion: OutlineDeleteState;
  readonly conflict: OutlineConflictState;
  readonly ownerVersion: number;
  readonly patchBlocked: boolean;
  readonly authorityChanged: boolean;
  readonly deleteBlocked: boolean;
  readonly error: unknown;
}

export interface OutlineSelectionSession {
  readonly nodeId: string;
  readonly getSnapshot: () => OutlineSelectionSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly isClean: () => boolean;
  readonly canEvict: () => boolean;
  readonly syncSelection: () => void;
  readonly reloadAuthoritative: () => void;
  readonly syncNode: (node: OutlineTreeNodeResource, freshlyRead?: boolean) => void;
  readonly dispose: () => void;
}

export interface OutlineSelectionDependencies {
  readonly patch?: OutlinePatchDependencies;
  readonly deletion?: OutlineDeleteDependencies;
}

export function createOutlineSelectionSession(
  initial: OutlineTreeNodeResource | OutlineNodeResource,
  client: QueryClient,
  isSelected: () => boolean,
  dependencies: OutlineSelectionDependencies = {}
): OutlineSelectionSession {
  const projectId = initial.project_id;
  const nodeId = initial.id;
  let patch = createOutlinePatchController(projectId, initial, client, dependencies.patch);
  const initialState = patch.getSnapshot();
  if (initialState.kind !== "editing") throw new Error("新建大纲编辑控制器状态非法");
  let conflict = createOutlineConflictController(initialState.base);
  let deletion = createOutlineDeleteController(projectId, nodeId, client, dependencies.deletion);
  const restored = deletion.getSnapshot();
  if (restored.kind === "settlement_pending" || restored.kind === "succeeded") {
    patch.setForm(restored.operation.form);
  }
  let generation = 0;
  let ownerVersion = 0;
  let error: unknown = null;
  let disposed = false;
  let stopPatch = (): void => undefined;
  let stopDelete = (): void => undefined;
  let stopConflict = (): void => undefined;
  const listeners = new Set<() => void>();

  function ownsSession(): boolean {
    return !disposed && error === null && !isRetiredSessionQueryClient(client);
  }
  function currentTreeNode(): OutlineTreeNodeResource | undefined {
    const tree = cachedOutlineTree(client, projectId);
    if (tree === undefined) return undefined;
    const found = findOutlineTreeNode(tree, nodeId);
    return found?.id === nodeId && found.project_id === projectId ? found : undefined;
  }
  function nodePresent(): boolean {
    return currentTreeNode() !== undefined;
  }
  function conflictEditable(): boolean {
    const current = conflict.getSnapshot();
    return current.kind === "editable" && current.generation === generation;
  }
  function canPatchRead(): boolean {
    const current = deletion.getSnapshot();
    return (
      ownsSession() && conflictEditable() && (current.kind === "ready" || current.kind === "has_children")
    );
  }
  function newerEditableNode(): OutlineTreeNodeResource | undefined {
    const current = patch.getSnapshot();
    const active = currentTreeNode();
    if (current.kind === "editing" && canPatchRead() && active && active.revision > current.base.revision)
      return active;
    return undefined;
  }
  function canPatch(): boolean {
    if (!isSelected() || !canPatchRead()) return false;
    const active = currentTreeNode();
    if (!active) return false;
    const current = patch.getSnapshot();
    // 写入口也核对当下的树，覆盖缓存成功通知中、会话尚未收到通知就触发旧按钮的情形。
    if (current.kind === "outcome_unknown")
      return current.current !== null && equalOutlineJson(outlineNodeFields(active), current.attempt.base);
    return current.kind !== "editing" || active.revision <= current.base.revision;
  }
  function canDeleteRead(): boolean {
    return ownsSession() && conflictEditable() && patch.getSnapshot().kind === "editing";
  }
  function canDelete(): boolean {
    return isSelected() && canDeleteRead() && nodePresent() && !newerEditableNode();
  }
  function wrapConflict(owner: OutlineConflictController): OutlineConflictController {
    const owns = (): boolean => !disposed && conflict === owner && !isRetiredSessionQueryClient(client);
    return {
      getSnapshot: owner.getSnapshot,
      subscribe: owner.subscribe,
      raise: (operationGeneration, input) => {
        if (owns()) owner.raise(operationGeneration, input);
      },
      dismiss: (operationGeneration, version) => {
        if (owns()) owner.dismiss(operationGeneration, version);
      },
      open: () => {
        if (owns()) owner.open();
      },
      loadCurrent: (operationGeneration, version) => {
        if (owns() && isSelected() && nodePresent()) owner.loadCurrent(operationGeneration, version);
      },
      dispose: () => undefined
    };
  }
  function wrapPatch(owner: OutlinePatchController): OutlinePatchController {
    const owns = (): boolean => patch === owner && canPatch();
    return {
      getSnapshot: owner.getSnapshot,
      subscribe: owner.subscribe,
      setForm(form) {
        if (owns() && owner.getSnapshot().kind === "editing") owner.setForm(form);
      },
      submit: () => (owns() ? owner.submit() : Promise.resolve(undefined)),
      checkAgain: () => (patch === owner && canPatchRead() ? owner.checkAgain() : Promise.resolve(undefined)),
      retryAfterReview: () => (owns() ? owner.retryAfterReview() : Promise.resolve(undefined)),
      dispose: () => undefined
    };
  }
  function wrapDelete(owner: OutlineDeleteController): OutlineDeleteController {
    const owns = (): boolean => deletion === owner && canDelete();
    return {
      outlineId: owner.outlineId,
      getSnapshot: owner.getSnapshot,
      subscribe: owner.subscribe,
      confirm: (node) => {
        if (!owns() || node.id !== nodeId || node.project_id !== projectId) return Promise.resolve();
        const active = currentTreeNode();
        const editing = patch.getSnapshot();
        if (active === undefined || editing.kind !== "editing") return Promise.resolve();
        if (active.children.length > 0) return owner.confirm(active);
        return owner.confirm({ ...editing.base, children: [] }, editing.form);
      },
      continueDelete: () => (owns() ? owner.continueDelete() : Promise.resolve()),
      checkAgain: () => (deletion === owner && canDeleteRead() ? owner.checkAgain() : Promise.resolve()),
      resetAfterChildren() {
        if (owns()) owner.resetAfterChildren();
      },
      dispose: () => undefined
    };
  }
  let patchController = wrapPatch(patch);
  let deleteController = wrapDelete(deletion);
  let conflictController = wrapConflict(conflict);
  let snapshot: OutlineSelectionSnapshot;
  function publish(): void {
    snapshot = Object.freeze({
      patchController,
      deleteController,
      conflictController,
      patch: patch.getSnapshot(),
      deletion: deletion.getSnapshot(),
      conflict: conflict.getSnapshot(),
      ownerVersion,
      patchBlocked: !canPatch(),
      authorityChanged: newerEditableNode() !== undefined,
      deleteBlocked: !canDelete(),
      error
    });
    for (const listener of [...listeners]) listener();
  }
  function bindMutations(): void {
    const patchOwner = patch;
    const deleteOwner = deletion;
    const operationGeneration = generation;
    stopPatch = patchOwner.subscribe(() => {
      if (disposed || patch !== patchOwner) return;
      const next = patchOwner.getSnapshot();
      if (next.kind === "conflict") {
        conflict.raise(operationGeneration, { kind: "patch", attempt: next.attempt, current: next.current });
      }
      publish();
    });
    stopDelete = deleteOwner.subscribe(() => {
      if (disposed || deletion !== deleteOwner) return;
      const next = deleteOwner.getSnapshot();
      if (next.kind === "conflict") {
        conflict.raise(operationGeneration, {
          kind: "delete",
          operation: next.operation,
          current: next.current
        });
      }
      publish();
    });
  }
  function replaceMutations(node: OutlineNodeResource, nextGeneration: number): void {
    let nextPatch: typeof patch | undefined;
    let nextDelete: OutlineDeleteController | undefined;
    try {
      nextPatch = createOutlinePatchController(projectId, node, client, dependencies.patch);
      nextDelete = createOutlineDeleteController(projectId, nodeId, client, dependencies.deletion);
    } catch (failure: unknown) {
      nextPatch?.dispose();
      nextDelete?.dispose();
      error = failure;
      return;
    }
    stopPatch();
    stopDelete();
    patch.dispose();
    deletion.dispose();
    patch = nextPatch;
    deletion = nextDelete;
    generation = nextGeneration;
    ownerVersion += 1;
    patchController = wrapPatch(patch);
    deleteController = wrapDelete(deletion);
    conflictController = wrapConflict(conflict);
    bindMutations();
  }
  function bindConflict(): void {
    const owner = conflict;
    stopConflict = owner.subscribe(() => {
      if (disposed || conflict !== owner) return;
      const next = owner.getSnapshot();
      if (next.kind === "editable" && next.generation !== generation) {
        replaceMutations(next.node, next.generation);
      }
      publish();
    });
  }
  function resetToNode(node: OutlineTreeNodeResource): void {
    let nextPatch: typeof patch | undefined;
    let nextDelete: OutlineDeleteController | undefined;
    let nextConflict: OutlineConflictController | undefined;
    try {
      nextPatch = createOutlinePatchController(projectId, node, client, dependencies.patch);
      const nextState = nextPatch.getSnapshot();
      if (nextState.kind !== "editing") throw new Error("刷新后编辑状态非法");
      nextConflict = createOutlineConflictController(nextState.base);
      nextDelete = createOutlineDeleteController(projectId, nodeId, client, dependencies.deletion);
    } catch (failure: unknown) {
      nextPatch?.dispose();
      nextDelete?.dispose();
      nextConflict?.dispose();
      error = failure;
      publish();
      return;
    }
    stopPatch();
    stopDelete();
    stopConflict();
    patch.dispose();
    deletion.dispose();
    conflict.dispose();
    patch = nextPatch;
    deletion = nextDelete;
    conflict = nextConflict;
    generation = 0;
    ownerVersion += 1;
    patchController = wrapPatch(patch);
    deleteController = wrapDelete(deletion);
    conflictController = wrapConflict(conflict);
    bindMutations();
    bindConflict();
    publish();
  }
  function isClean(): boolean {
    const currentPatch = patch.getSnapshot();
    const currentDelete = deletion.getSnapshot();
    const currentConflict = conflict.getSnapshot();
    return (
      error === null &&
      currentPatch.kind === "editing" &&
      currentDelete.kind === "ready" &&
      currentConflict.kind === "editable" &&
      currentPatch.error === null &&
      currentPatch.refreshError === null &&
      currentDelete.error === null &&
      currentPatch.form.title === currentPatch.original.title &&
      currentPatch.form.body === currentPatch.original.body &&
      currentPatch.form.order_index === currentPatch.original.order_index &&
      currentPatch.form.metadata === currentPatch.original.metadata
    );
  }
  bindMutations();
  bindConflict();
  publish();
  const treeKey = qk.outlineTree(projectId);
  const stopTree = client.getQueryCache().subscribe((event) => {
    const key = event.query.queryKey as readonly unknown[];
    if (key.length !== treeKey.length || !key.every((value, index) => value === treeKey[index])) return;
    if (
      patch.getSnapshot().kind === "outcome_unknown" &&
      event.type === "updated" &&
      event.action.type === "success" &&
      !event.action.manual
    ) {
      const tree = cachedOutlineTree(client, projectId);
      // 只有本次 GET 提交的树能结算旧写入；手动写缓存、取消回滚和已被替换的结果均不算。
      if (tree && tree === event.action.data && ownsSession()) {
        patch.observeTreeNode(findOutlineTreeNode(tree, nodeId));
        return;
      }
    }
    publish();
  });
  return {
    nodeId,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isClean,
    canEvict() {
      // 409 的 current 只替换表单，不能用仍旧落后的树重建这份干净的编辑基线。
      const state = patch.getSnapshot();
      return (
        isClean() &&
        (generation === 0 ||
          (state.kind === "editing" && (currentTreeNode()?.revision ?? 0) >= state.base.revision))
      );
    },
    syncSelection() {
      if (!disposed) publish();
    },
    reloadAuthoritative() {
      const active = newerEditableNode();
      if (ownsSession() && isSelected() && active) resetToNode(active);
    },
    syncNode(node, freshlyRead = false) {
      const activeNode = currentTreeNode();
      if (!ownsSession() || node.id !== nodeId || node.project_id !== projectId || activeNode === undefined)
        return;
      const current = patch.getSnapshot();
      if (newerEditableNode() && isClean()) {
        resetToNode(activeNode);
        return;
      }
      if (
        current.kind !== "succeeded" ||
        (current.refreshError !== null && !freshlyRead) ||
        activeNode.revision < current.node.revision ||
        conflict.getSnapshot().kind !== "editable"
      )
        return;
      resetToNode(activeNode);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopPatch();
      stopDelete();
      stopConflict();
      stopTree();
      patch.dispose();
      deletion.dispose();
      conflict.dispose();
      listeners.clear();
    }
  };
}
