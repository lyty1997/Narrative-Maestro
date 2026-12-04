/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：隔离大纲修订冲突快照，只允许显式加载服务端版本。
 */

import {
  OutlineDeleteRequestSchema,
  OutlineNodeResourceSchema,
  OutlinePatchRequestSchema,
  OutlineTreeNodeResourceSchema,
  UuidSchema,
  type OutlineNodeResource,
  type OutlineTreeNodeResource
} from "@narrative-maestro/shared";
import { z } from "zod";

import { parseIdempotencyKey } from "../../api/idempotency.ts";
import type { FrozenOutlineDeleteOperation } from "./delete-controller.ts";
import { equalOutlineJson, freezeOutlineJson } from "./operation-utils.ts";
import type { FrozenOutlinePatchAttempt } from "./patch-controller.ts";
import {
  outlinePatchBodyFromForm,
  outlinePatchFormFromNode,
  snapshotOutlineNode,
  type OutlinePatchForm
} from "./patch-draft.ts";

const CanonicalUuid = UuidSchema.refine((id) => id === id.toLowerCase());
const FormSchema = z.strictObject({
  title: z.string(),
  body: z.string(),
  order_index: z.string(),
  metadata: z.string()
});
const PatchAttemptSchema = z.strictObject({
  projectId: CanonicalUuid,
  outlineId: CanonicalUuid,
  base: OutlineNodeResourceSchema,
  form: FormSchema,
  body: OutlinePatchRequestSchema,
  traceId: CanonicalUuid
});
const DeleteOperationSchema = z.strictObject({
  projectId: CanonicalUuid,
  outlineId: CanonicalUuid,
  base: OutlineNodeResourceSchema,
  form: FormSchema,
  body: OutlineDeleteRequestSchema,
  identity: z.strictObject({ idempotencyKey: z.string(), traceId: CanonicalUuid })
});
const ConflictInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("patch"),
    attempt: PatchAttemptSchema,
    current: OutlineNodeResourceSchema
  }),
  z.strictObject({
    kind: z.literal("delete"),
    operation: DeleteOperationSchema,
    current: OutlineNodeResourceSchema
  })
]);

export type OutlineConflictEvidence =
  | Readonly<{ kind: "patch"; attempt: FrozenOutlinePatchAttempt; current: OutlineNodeResource }>
  | Readonly<{ kind: "delete"; operation: FrozenOutlineDeleteOperation; current: OutlineNodeResource }>;

export type OutlineConflictState =
  | Readonly<{ kind: "editable"; generation: number; node: OutlineNodeResource; form: OutlinePatchForm }>
  | Readonly<{
      kind: "conflict";
      generation: number;
      evidence: OutlineConflictEvidence;
      open: boolean;
      dialogVersion: number;
    }>
  | Readonly<{ kind: "failed_closed"; generation: number; error: unknown }>;

export type OutlineConflictEvent =
  | Readonly<{ kind: "raise"; generation: number; input: unknown }>
  | Readonly<{ kind: "dismiss" | "load_current"; generation: number; dialogVersion: number }>
  | Readonly<{ kind: "open" }>;

export interface OutlineConflictController {
  readonly getSnapshot: () => OutlineConflictState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly raise: (generation: number, input: unknown) => void;
  readonly dismiss: (generation: number, dialogVersion: number) => void;
  readonly open: () => void;
  readonly loadCurrent: (generation: number, dialogVersion: number) => void;
  readonly dispose: () => void;
}

export class OutlineConflictControllerError extends Error {
  override readonly name = "OutlineConflictControllerError";
}

function freezeEvidence(input: unknown, expected: OutlineNodeResource): OutlineConflictEvidence {
  const parsed = ConflictInputSchema.parse(input);
  const local = parsed.kind === "patch" ? parsed.attempt : parsed.operation;
  const base = snapshotOutlineNode(local.base);
  const current = snapshotOutlineNode(parsed.current);
  if (
    local.projectId !== expected.project_id ||
    local.outlineId !== expected.id ||
    !equalOutlineJson(base, expected) ||
    current.project_id !== expected.project_id ||
    current.id !== expected.id ||
    current.revision <= base.revision
  ) {
    throw new OutlineConflictControllerError("冲突快照身份或 revision 不一致");
  }
  if (parsed.kind === "patch") {
    const form = Object.freeze({ ...parsed.attempt.form });
    const body = outlinePatchBodyFromForm(base, outlinePatchFormFromNode(base), form);
    if (!equalOutlineJson(body, parsed.attempt.body))
      throw new OutlineConflictControllerError("冲突表单与冻结 PATCH 不一致");
    if (body.metadata !== undefined) freezeOutlineJson(body.metadata);
    const attempt: FrozenOutlinePatchAttempt = Object.freeze({
      projectId: local.projectId,
      outlineId: local.outlineId,
      base,
      form,
      body,
      traceId: parsed.attempt.traceId
    });
    return Object.freeze({ kind: "patch", attempt, current });
  }
  const idempotencyKey = parseIdempotencyKey(parsed.operation.identity.idempotencyKey);
  if (!idempotencyKey.startsWith("outline.delete:") || parsed.operation.body.revision !== base.revision)
    throw new OutlineConflictControllerError("冲突删除身份或 revision 不一致");
  const operation: FrozenOutlineDeleteOperation = Object.freeze({
    projectId: local.projectId,
    outlineId: local.outlineId,
    base,
    form: Object.freeze({ ...parsed.operation.form }),
    body: Object.freeze({ revision: parsed.operation.body.revision }),
    identity: Object.freeze({ idempotencyKey, traceId: parsed.operation.identity.traceId })
  });
  return Object.freeze({ kind: "delete", operation, current });
}

export function reduceOutlineConflict(
  state: OutlineConflictState,
  event: OutlineConflictEvent
): OutlineConflictState {
  if (event.kind === "raise") {
    if (state.kind !== "editable" || event.generation !== state.generation) return state;
    try {
      const evidence = freezeEvidence(event.input, state.node);
      return Object.freeze({
        kind: "conflict",
        generation: state.generation,
        evidence,
        open: true,
        dialogVersion: 0
      });
    } catch (error: unknown) {
      return Object.freeze({ kind: "failed_closed", generation: state.generation, error });
    }
  }
  if (state.kind !== "conflict") return state;
  switch (event.kind) {
    case "dismiss":
      return state.open &&
        event.generation === state.generation &&
        event.dialogVersion === state.dialogVersion
        ? Object.freeze({ ...state, open: false })
        : state;
    case "open":
      return state.open
        ? state
        : Object.freeze({ ...state, open: true, dialogVersion: state.dialogVersion + 1 });
    case "load_current":
      if (!state.open || event.generation !== state.generation || event.dialogVersion !== state.dialogVersion)
        return state;
      return Object.freeze({
        kind: "editable",
        generation: state.generation + 1,
        node: state.evidence.current,
        form: outlinePatchFormFromNode(state.evidence.current)
      });
    default:
      return state;
  }
}

export function createOutlineConflictController(
  initial: OutlineNodeResource | OutlineTreeNodeResource
): OutlineConflictController {
  let fields: unknown = initial;
  if ("children" in initial) {
    const tree = OutlineTreeNodeResourceSchema.parse(initial);
    const flat: Record<string, unknown> = { ...tree };
    delete flat["children"];
    fields = flat;
  }
  const node = snapshotOutlineNode(fields);
  if (node.id !== node.id.toLowerCase() || node.project_id !== node.project_id.toLowerCase()) {
    throw new OutlineConflictControllerError("大纲冲突身份必须是 lowercase canonical UUID");
  }
  let state: OutlineConflictState = Object.freeze({
    kind: "editable",
    generation: 0,
    node,
    form: outlinePatchFormFromNode(node)
  });
  let disposed = false;
  const listeners = new Set<() => void>();
  const dispatch = (event: OutlineConflictEvent): void => {
    if (disposed) return;
    const next = reduceOutlineConflict(state, event);
    if (next === state) return;
    state = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    getSnapshot: () => state,
    subscribe(listener) {
      if (disposed) return () => undefined;
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    raise(generation, input) {
      dispatch({ kind: "raise", generation, input });
    },
    dismiss(generation, dialogVersion) {
      dispatch({ kind: "dismiss", generation, dialogVersion });
    },
    open() {
      dispatch({ kind: "open" });
    },
    loadCurrent(generation, dialogVersion) {
      dispatch({ kind: "load_current", generation, dialogVersion });
    },
    dispose() {
      disposed = true;
      listeners.clear();
    }
  };
}
