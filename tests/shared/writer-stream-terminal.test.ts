/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证 Writer 跨 chunk usage journal 与 live/replay terminal 的共享一致性判定。
 */

import { describe, expect, it } from "vitest";

import {
  findWriterTerminalUsageViolation,
  LlmStreamErrorCodeSchema,
  WriterErrorPayloadSchema,
  type WriterDonePayload,
  type WriterObservedUsageEvidence
} from "@narrative-maestro/shared";

const USAGE_ID_1 = "00000000-0000-7000-8000-000000000101";
const USAGE_ID_2 = "00000000-0000-7000-8000-000000000102";
const PRIOR_USAGE_ID = "00000000-0000-7000-8000-000000000103";

function usage(
  usageEventId: string,
  attemptStatus: WriterObservedUsageEvidence["attempt_status"]
): WriterObservedUsageEvidence {
  return { usage_event_id: usageEventId, attempt_status: attemptStatus };
}

function succeededTerminal(usageEventIds: readonly string[]): WriterDonePayload {
  return { completion_status: "succeeded", usage_event_ids: [...usageEventIds] };
}

it("正式生成的归属冲突只回显请求的安排，不重试，不归给模型", () => {
  const error = { error_code: "rule.not_found", params: { rule_id: USAGE_ID_1 }, retryable: false };
  expect(WriterErrorPayloadSchema.parse(error)).toEqual(error);
  expect(LlmStreamErrorCodeSchema.safeParse(error.error_code).success).toBe(false);
  for (const invalid of [
    { ...error, retryable: true },
    { ...error, params: {} },
    { ...error, params: { rule_id: "缺失" } },
    { ...error, params: { ...error.params, chapter_id: USAGE_ID_2 } }
  ])
    expect(WriterErrorPayloadSchema.safeParse(invalid).success).toBe(false);
});

describe("findWriterTerminalUsageViolation", () => {
  it.each(["failed", "partial_failed"] as const)(
    "live success 只有 %s attempt 时报告 successful_attempt_missing",
    (attemptStatus) => {
      expect(
        findWriterTerminalUsageViolation({
          terminal: succeededTerminal([USAGE_ID_1]),
          observedUsage: [usage(USAGE_ID_1, attemptStatus)],
          deliveryMode: "live"
        })
      ).toBe("successful_attempt_missing");
    }
  );

  it("terminal replay 不得携带当前连接已观察到的 usage", () => {
    expect(
      findWriterTerminalUsageViolation({
        terminal: succeededTerminal([USAGE_ID_1]),
        observedUsage: [usage(USAGE_ID_1, "succeeded")],
        deliveryMode: "terminal_replay"
      })
    ).toBe("terminal_replay_contains_observed_usage");
  });

  it("terminal usage identity 必须唯一", () => {
    expect(
      findWriterTerminalUsageViolation({
        terminal: succeededTerminal([USAGE_ID_1, USAGE_ID_1]),
        observedUsage: [usage(USAGE_ID_1, "succeeded")],
        deliveryMode: "live"
      })
    ).toBe("duplicate_terminal_usage_identity");
  });

  it("terminal IDs 不得遗漏 observed journal", () => {
    expect(
      findWriterTerminalUsageViolation({
        terminal: succeededTerminal([USAGE_ID_2]),
        observedUsage: [usage(USAGE_ID_1, "failed"), usage(USAGE_ID_2, "succeeded")],
        deliveryMode: "live"
      })
    ).toBe("observed_usage_not_covered");
  });

  it("terminal IDs 必须以 observed journal 作为有序后缀", () => {
    expect(
      findWriterTerminalUsageViolation({
        terminal: succeededTerminal([PRIOR_USAGE_ID, USAGE_ID_2, USAGE_ID_1]),
        observedUsage: [usage(USAGE_ID_1, "failed"), usage(USAGE_ID_2, "succeeded")],
        deliveryMode: "live"
      })
    ).toBe("observed_usage_not_ordered_suffix");
  });

  it("合法 live 与零 usage terminal replay 均通过", () => {
    expect(
      findWriterTerminalUsageViolation({
        terminal: succeededTerminal([PRIOR_USAGE_ID, USAGE_ID_1, USAGE_ID_2]),
        observedUsage: [usage(USAGE_ID_1, "failed"), usage(USAGE_ID_2, "succeeded")],
        deliveryMode: "live"
      })
    ).toBeNull();
    expect(
      findWriterTerminalUsageViolation({
        terminal: succeededTerminal([PRIOR_USAGE_ID]),
        observedUsage: [],
        deliveryMode: "terminal_replay"
      })
    ).toBeNull();
  });
});
