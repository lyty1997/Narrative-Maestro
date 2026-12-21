"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在本人确认分享范围前单独核对本次申请，旧工具必须由作者显式选择。
 */

import * as React from "react";
import {
  CliPairCodeSchema,
  CliPreviewRequestSchema,
  CliPreviewSchema,
  cliExecutorLabel,
  type CliBoundGrant,
  type CliPreview,
  type CliBinding
} from "@narrative-maestro/shared";
import { defineEndpoint, requestJson } from "../../api/client.ts";
import { presentApiError } from "../../api/errors.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { activeGrant } from "./api.ts";
import type { CliLifetime } from "./lifetime.ts";
import styles from "./assistant.module.css";
const endpoint = defineEndpoint({
  method: "POST",
  path: () => "/api/v1/cli-pair-previews",
  requestSchema: CliPreviewRequestSchema,
  body: (body) => body,
  responseSchema: CliPreviewSchema,
  policy: { csrf: "required", idempotency: "forbidden", response: "json" }
});

export function assistantName(source: CliBinding | CliPreview | null | undefined): string {
  return cliExecutorLabel(source?.assistant).replace(/^外部助手 · /u, "");
}

export function pairName(source: CliBinding | CliPreview | null): string {
  return source ? cliExecutorLabel(source.assistant) + " · " + source.device_name : "外部助手";
}
function PairNotice({ detail }: { detail: CliPreview | null }): React.ReactElement {
  return (
    <div className={styles["warning"]}>
      <strong>{pairName(detail)}</strong>
      {detail ? (
        <p>
          请核对设备和助手。助手名称由客户端声明。请在{" "}
          {new Date(detail.pending_until).toLocaleTimeString("zh-CN", { hour12: false })} 前确认。
        </p>
      ) : (
        <p>旧版本机前台无法核对设备与助手。请确认配对码来自你刚刚启动的工具。</p>
      )}
      <p>选中的内容可能传到另一台设备及其助手服务。已经交出的副本无法远程删除。</p>
    </div>
  );
}

export function usePairReview<T extends { pair_code: string }>(owner: CliLifetime, projectId?: string) {
  const [code, setCode] = React.useState("");
  const [legacy, setLegacy] = React.useState(false);
  const [checking, setChecking] = React.useState(false);
  const [error, setError] = React.useState("");
  const [review, setReview] = React.useState<{
    input: T;
    detail: CliPreview | null;
    previous: CliBoundGrant | null;
    conflict: string;
  } | null>(null);
  const pending = React.useRef<AbortController | null>(null);
  const title = React.useRef<HTMLHeadingElement>(null);
  React.useLayoutEffect(() => {
    if (review) title.current?.focus();
  }, [review]);
  React.useEffect(
    () => () => {
      pending.current?.abort();
    },
    []
  );
  const reset = () => {
    pending.current?.abort();
    pending.current = null;
    setChecking(false);
    setReview(null);
    setError("");
  };
  async function check(input: T, conflict = "") {
    if (pending.current || (review && !conflict)) return;
    const controller = new AbortController();
    pending.current = controller;
    setReview(null);
    setChecking(true);
    setError("");
    try {
      owner.check();
      const signal = AbortSignal.any([owner.signal, controller.signal, AbortSignal.timeout(15000)]);
      const detail = legacy
        ? null
        : (
            await requestJson(endpoint, {
              input: { pair_code: input.pair_code },
              context: createQueryOperationContextOwner()(signal),
              assertActive: owner.check
            })
          ).data;
      signal.throwIfAborted();
      owner.check();
      const previous =
        projectId === undefined
          ? null
          : await activeGrant(projectId, createQueryOperationContextOwner()(signal));
      signal.throwIfAborted();
      owner.check();
      const snapshot = {
        ...input,
        ...(detail && { session_id: detail.session_id }),
        ...(projectId !== undefined && { expected_grant_id: previous?.grant_id ?? null })
      };
      if (new TextEncoder().encode(JSON.stringify(snapshot)).length > 32 * 1024) {
        setError("这次选择的内容太多，请减少后再核对。");
        return;
      }
      setReview({ input: snapshot, detail, previous, conflict });
    } catch (reason) {
      if (controller.signal.aborted || owner.signal.aborted) return;
      const issue = presentApiError(reason);
      setError(conflict + (issue.kind === "api_error" ? issue.message : "暂时无法核对配对申请，请重试。"));
    } finally {
      if (!controller.signal.aborted && !owner.signal.aborted) {
        pending.current = null;
        setChecking(false);
      }
    }
  }
  const waiting = checking ? (
    <div className={styles["stack"]}>
      <p role="status">正在核对设备与助手…</p>
      <button type="button" onClick={reset}>
        返回修改
      </button>
    </div>
  ) : null;
  const errorId = React.useId();
  const invalid = !!code && !CliPairCodeSchema.safeParse(code).success;
  const field = (
    <>
      <label>
        配对码
        <input
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="off"
          placeholder="粘贴外部助手本次显示的配对码"
          required
          aria-invalid={invalid}
          aria-describedby={invalid ? errorId : undefined}
          value={code}
          onChange={(event) => {
            setCode(event.target.value.trim());
            setLegacy(false);
            setError("");
          }}
        />
      </label>
      {invalid ? (
        <p id={errorId} role="alert">
          配对码不完整，请重新复制。
        </p>
      ) : null}
      <fieldset>
        <legend>兼容选项</legend>
        <label>
          <input
            type="checkbox"
            checked={legacy}
            onChange={(event) => {
              setLegacy(event.target.checked);
              setError("");
            }}
          />
          使用旧版本机前台
        </label>
      </fieldset>
      {error ? <p role="alert">{error}</p> : null}
    </>
  );
  return {
    code,
    field,
    waiting,
    preview: review?.input,
    previous: review?.previous,
    assistant: assistantName(review?.detail),
    recheck: (message: string) => {
      if (review) void check(review.input, message);
    },
    title,
    notice: review ? (
      <>
        {review.conflict ? (
          <p className={styles["warning"]} role="alert">
            {review.conflict}
          </p>
        ) : null}
        <PairNotice detail={review.detail} />
      </>
    ) : null,
    check,
    reset
  };
}
