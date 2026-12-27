/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：Windows 本人确认只沿原委托查询、申请和确认，拒绝代签、变更目标和迟到响应。
 */

import { sharedDevice } from "./shared-device.ts";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createUuidV7, type CliRenewActive, type CliBinding } from "@narrative-maestro/shared";
import { connectionFiles } from "./ssh.ts";
import { storedRequest } from "./device-request.ts";
import { requireCurrent } from "./files.ts";
import { signHello, type HelloBinding } from "./hello.ts";
import { renewalFrames, single, type Session } from "./session.ts";
import { LostSession, type Delegation } from "./delegation.ts";
import type { Registration } from "./package.ts";

type Frames = ReturnType<typeof renewalFrames>;
type Frame<T> = (frames: Frames) => Promise<T>;
type Use = <T>(send: Frame<T>) => Promise<T>;
export type Checked = CliRenewActive | "pending" | "ended" | "unknown";
export type Confirmation = "web" | "ended" | "changed" | "unknown" | { updated: true; expires_at: string };
export interface Renewal {
  status(): Promise<Checked>;
  continueAfterClick(visible: CliRenewActive, signal: AbortSignal): Promise<Confirmation>;
}

function hello(row: Registration): HelloBinding | undefined {
  const target = row.entry.target;
  if (target?.kind !== "ssh") return;
  try {
    const { data } = storedRequest(row, connectionFiles(dirname(dirname(row.path)), target));
    return data.hello_public_key
      ? { requestId: data.request_id, publicKey: data.hello_public_key }
      : undefined;
  } catch {
    // 无法核对原登记时只允许回原网页，绝不创建或替换凭据。
    return;
  }
}

// 独立命令一次请求一次连接。打开 Windows Hello 时不保留凭据或 SSH 进程。
export function independentRenewal(ref: Delegation, signal: AbortSignal): Renewal {
  const { registration, id } = ref;
  return renewal(registration, id, "independent", async (send) => {
    signal.throwIfAborted();
    const secret = ref.restore();
    try {
      const result = await single(
        { registration, shared: ref.shared, session_id: id, secret, signal },
        (channel) => send(renewalFrames(channel))
      );
      ref.current(() => undefined);
      return result;
    } finally {
      secret.fill(0);
    }
  });
}

// 前台只借原连接，不尝试用前台证明新开一次连接。
export function foregroundRenewal(
  session: Session,
  turn: <T>(send: () => Promise<T>) => Promise<T> = (send) => send()
): Renewal {
  return renewal(session.registration, session.session_id, "foreground", (send) =>
    turn(() => {
      session.signal.throwIfAborted();
      return send(renewalFrames(session));
    })
  );
}
function renewal(row: Registration, id: string, mode: CliBinding["mode"], use: Use): Renewal {
  const check = async (): Promise<Checked> => {
    try {
      const status = await use((f) => f.status());
      if ("error_code" in status) return status.error_code === "cli.grant_invalid" ? "ended" : "unknown";
      if ("state" in status) return "pending";
      const { binding } = status;
      return binding.session_id === id &&
        binding.mode === mode &&
        ("sharing" in binding
          ? mode === "independent" && sharedDevice(row)
          : binding.assistant === row.entry.assistant && (mode === "foreground" || !sharedDevice(row)))
        ? status
        : "ended";
    } catch (e) {
      return e instanceof LostSession ? "ended" : "unknown";
    }
  };
  return {
    status: check,
    async continueAfterClick(visible, signal) {
      try {
        if (signal.aborted) return "changed";
        const current = await check();
        if (current === "unknown" || current === "ended") return current;
        if (current === "pending" || !isDeepStrictEqual(current, visible)) return "changed";
        signal.throwIfAborted();
        const key = hello(row);
        if (!key) return "web";
        const result = await confirmOriginal(use, current, key, signal);
        requireCurrent(row);
        return result;
      } catch {
        return "unknown";
      }
    }
  };
}

// 展示的授权与截止必须仍对应当前挑战。人机交互不持有数据库锁，不在后台重发签名。
export async function confirmOriginal(
  use: Use,
  current: CliRenewActive,
  key: HelloBinding,
  signal: AbortSignal,
  sign: typeof signHello = signHello
): Promise<Confirmation> {
  const original = Date.parse(current.expires_at);
  const stopped = () => signal.aborted;
  const left = original - Date.now();
  if (left <= 0 || left > 300000 || stopped()) return "changed";
  const input = { grant_id: current.grant_id, operation_id: createUuidV7() };
  const challenge = await use(async (f) => {
    if (stopped() || original <= Date.now()) return;
    return f.challenge(input);
  });
  if (!challenge) return "changed";
  if ("error_code" in challenge) return challenge.error_code === "cli.grant_invalid" ? "ended" : "web";
  const until = Date.parse(challenge.expires_at);
  const timeout = until - Date.now();
  if (challenge.grant_expires_at !== current.expires_at || until > original || timeout <= 0 || stopped())
    return "changed";
  const bytes = Buffer.from(challenge.challenge, "base64url");
  let signature: Buffer | undefined;
  try {
    signature = await sign(key, bytes, Math.min(timeout, 120000), signal);
  } catch {
    return "web";
  } finally {
    bytes.fill(0);
  }
  if (!signature) return "web";
  try {
    if (stopped() || until <= Date.now()) return "changed";
    // 恢复系统存储、等候原连接都可能耗时。真正发送前再检查一次，不把迟到签名交给传输层。
    const proof = signature;
    const response = await use(async (f) => {
      if (stopped() || until <= Date.now()) return;
      return f.confirm({
        ...input,
        challenge_id: challenge.challenge_id,
        signature: proof.toString("base64url")
      });
    });
    if (!response) return "changed";
    if ("error_code" in response) {
      if (response.error_code === "cli.grant_invalid") return "ended";
      return response.error_code === "cli.scope_denied" ? "changed" : "unknown";
    }
    if (Date.parse(response.expires_at) <= Math.max(original, Date.now()) || stopped()) return "unknown";
    return response;
  } finally {
    signature.fill(0);
  }
}
