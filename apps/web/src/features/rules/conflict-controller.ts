/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：冻结 Rule 冲突证据，只允许显式加载服务端版本。
 */
import {
  RulePatchRequestSchema,
  RuleResourceSchema,
  UuidSchema,
  type RuleResource
} from "@narrative-maestro/shared";
import { z } from "zod";
import { equalOperationJson } from "../../api/operation-utils.ts";
import type { FrozenRulePatchAttempt } from "./patch-controller.ts";
import {
  rulePatchBodyFromForm,
  rulePatchFormFromRule,
  snapshotRule,
  type RulePatchForm
} from "./patch-draft.ts";

const CanonicalUuid = UuidSchema.refine((id) => id === id.toLowerCase());
const FormSchema = z.strictObject({
  detailed_outline: z.string(),
  writing_constraints: z.string(),
  hook_design: z.string()
});
const AttemptSchema = z.strictObject({
  projectId: CanonicalUuid,
  ruleId: CanonicalUuid,
  base: RuleResourceSchema.strict(),
  form: FormSchema,
  body: RulePatchRequestSchema,
  traceId: CanonicalUuid
});
const EvidenceSchema = z.strictObject({ attempt: AttemptSchema, current: RuleResourceSchema.strict() });
const EventSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("raise"),
    generation: z.number().int().nonnegative(),
    input: z.unknown()
  }),
  z.strictObject({
    kind: z.literal("dismiss"),
    generation: z.number().int().nonnegative(),
    dialogVersion: z.number().int().nonnegative()
  }),
  z.strictObject({
    kind: z.literal("load_current"),
    generation: z.number().int().nonnegative(),
    dialogVersion: z.number().int().nonnegative()
  }),
  z.strictObject({ kind: z.literal("open") })
]);
export interface RuleConflictEvidence {
  readonly attempt: FrozenRulePatchAttempt;
  readonly current: RuleResource;
}
export type RuleConflictState =
  | Readonly<{ kind: "editable"; generation: number; rule: RuleResource; form: RulePatchForm }>
  | Readonly<{
      kind: "conflict";
      generation: number;
      evidence: RuleConflictEvidence;
      open: boolean;
      dialogVersion: number;
    }>
  | Readonly<{ kind: "failed_closed"; generation: number; error: unknown }>;
export type RuleConflictEvent = z.infer<typeof EventSchema>;
export interface RuleConflictController {
  readonly getSnapshot: () => RuleConflictState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly raise: (generation: number, input: unknown) => void;
  readonly dismiss: (generation: number, dialogVersion: number) => void;
  readonly open: () => void;
  readonly loadCurrent: (generation: number, dialogVersion: number) => void;
  readonly dispose: () => void;
}
export class RuleConflictControllerError extends Error {
  override readonly name = "RuleConflictControllerError";
}

function freezeEvidence(input: unknown, expected: RuleResource): RuleConflictEvidence {
  const parsed = EvidenceSchema.parse(input);
  const base = snapshotRule(parsed.attempt.base);
  const current = snapshotRule(parsed.current);
  if (
    parsed.attempt.projectId !== expected.project_id ||
    parsed.attempt.ruleId !== expected.id ||
    !equalOperationJson(base, expected) ||
    current.project_id !== expected.project_id ||
    current.id !== expected.id ||
    current.volume_id !== expected.volume_id ||
    current.chapter_number !== expected.chapter_number ||
    current.revision <= base.revision
  )
    throw new RuleConflictControllerError("Rule 冲突身份或 revision 不一致");
  const form = Object.freeze({ ...parsed.attempt.form });
  const body = rulePatchBodyFromForm(base, rulePatchFormFromRule(base), form);
  if (!equalOperationJson(body, parsed.attempt.body))
    throw new RuleConflictControllerError("冻结表单与 PATCH 不一致");
  const attempt: FrozenRulePatchAttempt = Object.freeze({
    projectId: parsed.attempt.projectId,
    ruleId: parsed.attempt.ruleId,
    base,
    form,
    body,
    traceId: parsed.attempt.traceId
  });
  return Object.freeze({ attempt, current });
}

export function reduceRuleConflict(state: RuleConflictState, input: unknown): RuleConflictState {
  let event: ReturnType<typeof EventSchema.safeParse>;
  try {
    event = EventSchema.safeParse(input);
  } catch {
    return Object.freeze({
      kind: "failed_closed",
      generation: state.generation,
      error: new RuleConflictControllerError("未知或损坏的冲突状态事件")
    });
  }
  if (!event.success)
    return Object.freeze({
      kind: "failed_closed",
      generation: state.generation,
      error: new RuleConflictControllerError("未知或损坏的冲突状态事件")
    });
  if (event.data.kind === "raise") {
    if (state.kind !== "editable" || event.data.generation !== state.generation) return state;
    try {
      return Object.freeze({
        kind: "conflict",
        generation: state.generation,
        evidence: freezeEvidence(event.data.input, state.rule),
        open: true,
        dialogVersion: 0
      });
    } catch (error: unknown) {
      return Object.freeze({ kind: "failed_closed", generation: state.generation, error });
    }
  }
  if (state.kind !== "conflict") return state;
  switch (event.data.kind) {
    case "dismiss":
      return state.open &&
        event.data.generation === state.generation &&
        event.data.dialogVersion === state.dialogVersion
        ? Object.freeze({ ...state, open: false })
        : state;
    case "open":
      return state.open
        ? state
        : Object.freeze({ ...state, open: true, dialogVersion: state.dialogVersion + 1 });
    case "load_current":
      if (
        !state.open ||
        event.data.generation !== state.generation ||
        event.data.dialogVersion !== state.dialogVersion
      )
        return state;
      return Object.freeze({
        kind: "editable",
        generation: state.generation + 1,
        rule: state.evidence.current,
        form: rulePatchFormFromRule(state.evidence.current)
      });
  }
}
export function createRuleConflictController(initial: Readonly<RuleResource>): RuleConflictController {
  const rule = snapshotRule(RuleResourceSchema.strict().parse(initial));
  if (rule.id !== rule.id.toLowerCase() || rule.project_id !== rule.project_id.toLowerCase())
    throw new RuleConflictControllerError("Rule 冲突身份必须为规范 UUID");
  let state: RuleConflictState = Object.freeze({
    kind: "editable",
    generation: 0,
    rule,
    form: rulePatchFormFromRule(rule)
  });
  let disposed = false;
  const listeners = new Set<() => void>();
  const dispatch = (event: RuleConflictEvent): void => {
    if (disposed) return;
    const next = reduceRuleConflict(state, event);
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
