/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：固定展示时刻，验证本人确认的发送边界、取消、过期与丢回执。
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createUuidV7 as uuid,
  type CliRenewActive,
  type CliRenewConfirmPayload,
  type CliRenewChallengePayload
} from "@narrative-maestro/shared";
import { confirmOriginal } from "../../scripts/native/renewal.ts";
import type { renewalFrames } from "../../scripts/native/session.ts";

const at = (hourMinute: string) => "2026-12-21T" + hourMinute + ":00.000Z";
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at("10:55"));
});
afterEach(() => {
  vi.useRealTimers();
});
function scenario() {
  const current: CliRenewActive = {
    scope: "project",
    title: "雾里来信",
    grant_id: uuid(),
    expires_at: at("11:00"),
    binding: { session_id: uuid(), device_name: "隔离电脑", assistant: "antigravity", mode: "independent" }
  };
  const key = { requestId: uuid(), publicKey: "仅供测试" };
  const id = uuid(),
    bytes = Buffer.alloc(32, 3);
  const stop = new AbortController();
  const issued: CliRenewChallengePayload[] = [],
    sent: CliRenewConfirmPayload[] = [];
  const frames: ReturnType<typeof renewalFrames> = {
    status: () => Promise.reject(new Error("不读作品")),
    challenge: (ref) => {
      issued.push(ref);
      return Promise.resolve({
        challenge_id: id,
        challenge: bytes.toString("base64url"),
        grant_expires_at: current.expires_at,
        expires_at: at("10:57")
      });
    },
    confirm: (p) => {
      sent.push(p);
      return Promise.resolve({ updated: true, expires_at: at("11:55") });
    }
  };
  const signature = Buffer.alloc(256, 7);
  const perform = (beforeSend?: () => void, onSign?: () => void) =>
    confirmOriginal(
      (fn) => {
        beforeSend?.();
        return fn(frames);
      },
      current,
      key,
      stop.signal,
      (binding, raw, remaining, signal) => {
        expect(binding).toBe(key);
        expect(signal).toBe(stop.signal);
        expect(raw.equals(bytes)).toBe(true);
        expect(remaining).toBe(120000);
        onSign?.();
        return Promise.resolve(signature);
      }
    );
  return { issued, sent, current, id, stop, signature, perform, frames };
}

it("10:55 只签挑战原字节并原样展示写作机的 11:55，原号原授权只确认一次", async () => {
  const s = scenario(),
    encoded = s.signature.toString("base64url");
  expect(await s.perform()).toEqual({ updated: true, expires_at: at("11:55") });
  expect(s.issued).toHaveLength(1);
  expect(s.sent).toEqual([
    {
      grant_id: s.current.grant_id,
      operation_id: s.issued[0]?.operation_id,
      challenge_id: s.id,
      signature: encoded
    }
  ]);
  expect(s.signature.every((x) => x === 0)).toBe(true);
});
it.each(["10:54", "11:00"])("%s 不发挑战，也不调用系统", async (time) => {
  vi.setSystemTime(at(time));
  const s = scenario();
  expect(await s.perform()).toBe("changed");
  expect(s.issued).toHaveLength(0);
  expect(s.sent).toHaveLength(0);
});
it.each(["取消", "到期"])("确认进入传输前等待时%s，签名不得离开进程", async (reason) => {
  const s = scenario();
  const reply = await s.perform(() => {
    if (s.issued.length) {
      if (reason === "取消") s.stop.abort();
      else vi.setSystemTime(at("10:57"));
    }
  });
  expect(s.sent).toHaveLength(0);
  expect(reply).toBe("changed");
  expect(s.signature.every((x) => x === 0)).toBe(true);
});
it("本人关闭窗口后系统迟到返回签名，清除签名且不提交", async () => {
  const s = scenario();
  expect(
    await s.perform(undefined, () => {
      s.stop.abort();
    })
  ).toBe("changed");
  expect(s.sent).toHaveLength(0);
  expect(s.signature.every((x) => x === 0)).toBe(true);
});
it("系统验证不可用时回原网页，挑战副本清零，绝不发确认", async () => {
  const s = scenario();
  let raw: Buffer | undefined;
  const answer = await confirmOriginal(
    (fn) => fn(s.frames),
    s.current,
    { requestId: uuid(), publicKey: "隔离绑定" },
    s.stop.signal,
    (_key, bytes) => {
      raw = bytes;
      return Promise.reject(new Error("系统验证不可用"));
    }
  );
  expect(answer).toBe("web");
  expect(raw?.every((x) => x === 0)).toBe(true);
  expect(s.sent).toHaveLength(0);
});
it("确认已发后丢失回执，禁止默认为成功或重复发送", async () => {
  const s = scenario();
  s.frames.confirm = (p) => {
    s.sent.push(p);
    return Promise.resolve({ error_code: "system.dependency_unavailable" });
  };
  expect(await s.perform()).toBe("unknown");
  expect(s.sent).toHaveLength(1);
  expect(s.signature.every((x) => x === 0)).toBe(true);
});
