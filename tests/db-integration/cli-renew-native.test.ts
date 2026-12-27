/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实原生帧对接受信测试入口，签名只由隔离标准密钥产生，不代表本人已通过验证。
 */

import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, it, expect } from "vitest";
import { z } from "zod";
import { createUuidV7 as uuid, CliRenewActiveSchema } from "@narrative-maestro/shared";
import { openCliFixture, type CliFixture } from "./cli-fixture.ts";
import { setup } from "./cli-renew-fixture.ts";
import {
  client,
  notice,
  digest,
  encode,
  installPath,
  receipt,
  type Registration
} from "../../scripts/native/package.ts";
import { renewalFrames, type Session } from "../../scripts/native/session.ts";
import { confirmOriginal, foregroundRenewal } from "../../scripts/native/renewal.ts";
import { Reminder, type Decision, type Notice } from "../../scripts/native/reminder.ts";
import { ephemeral } from "../scripts/device-sample.ts";

let f: CliFixture;
beforeAll(async () => {
  f = await openCliFixture();
});
afterAll(async () => {
  await f.close();
});

it.each(["project", "catalog"] as const)(
  "%s 以历史原生帧和真实数据库核对取消、旧截止、回执丢失与签名保真",
  async (scope) => {
    const g = await setup(f, scope, { mode: "foreground" });
    await g.shift();
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "nm-native-renew-")));
    const controller = new AbortController();
    const secret = Buffer.from(g.p.identity.proof, "base64url");
    try {
      const row: Registration = {
        path: installPath(root, "1.0.0"),
        entry: {
          assistant: "antigravity",
          entry_id: g.p.registration.entry_id,
          target: {
            kind: "ssh",
            name: "隔离书房",
            device_id: g.channel.deviceId,
            host: "127.0.0.1",
            port: 12345,
            account: "nm-writer",
            host_key: ephemeral()
          }
        },
        package: {
          version: "1.0.0",
          arch: "x64",
          platform: process.platform === "win32" ? "win32" : "linux",
          protocol: 2,
          files: { [client]: digest("客户端"), [notice]: digest("说明") }
        }
      };
      mkdirSync(dirname(row.path));
      writeFileSync(join(root, receipt), encode(row));
      const calls: string[] = [];
      let lose = false;
      const session: Session = {
        registration: row,
        secret,
        session_id: g.p.identity.session_id,
        signal: controller.signal,
        ssh: {
          async exchange(body) {
            const data: unknown = JSON.parse(body);
            const frame = z
              .strictObject({
                op: z.enum(["status", "renew.challenge", "renew.confirm"]),
                v: z.literal(2),
                session_id: z.literal(session.session_id),
                payload: z.record(z.string(), z.unknown()),
                proof: z.string()
              })
              .parse(data);
            expect(frame.proof === g.p.identity.proof).toBe(true);
            if (frame.op === "status") expect(frame.payload).toEqual({ for_renewal: true });
            calls.push(frame.op);
            expect((await g.live(frame)).status).toBe(400);
            const result = await g.historical(frame);
            if (lose && frame.op === "renew.confirm" && result.status === 200) throw new Error("回执丢失");
            return Buffer.from(JSON.stringify(result.body));
          },
          close: () => Promise.resolve()
        }
      };
      const wire = renewalFrames(session);
      const visible = CliRenewActiveSchema.parse(await foregroundRenewal(session).status());
      const key = { requestId: uuid(), publicKey: g.signer.publicKey };
      const initial = await g.state();
      expect(
        await confirmOriginal(
          (fn) => fn(wire),
          visible,
          key,
          controller.signal,
          () => Promise.resolve(undefined)
        )
      ).toBe("web");
      const stale = { ...visible, expires_at: new Date(Date.parse(visible.expires_at) - 1000).toISOString() };
      expect(
        await confirmOriginal(
          (fn) => fn(wire),
          stale,
          key,
          controller.signal,
          () => Promise.reject(new Error("截止变化不应调用系统"))
        )
      ).toBe("changed");
      expect(calls).toEqual(["status", "renew.challenge", "renew.challenge"]);
      expect(await g.state()).toEqual(initial);
      let signature: Buffer | undefined;
      lose = scope === "catalog";
      const answer = confirmOriginal(
        (fn) => fn(wire),
        visible,
        key,
        controller.signal,
        (_binding, bytes, limit) => {
          expect(limit).toBeGreaterThan(0);
          expect(limit).toBeLessThanOrEqual(120000);
          signature = Buffer.from(g.signer.sign(bytes.toString("base64url")), "base64url");
          return Promise.resolve(signature);
        }
      );
      if (lose) await expect(answer).rejects.toThrow("回执丢失");
      else expect(await answer).toMatchObject({ updated: true });
      expect(signature?.every((b) => b === 0)).toBe(true);
      expect(calls.filter((c) => c === "renew.confirm")).toHaveLength(1);
      const status = CliRenewActiveSchema.parse(await foregroundRenewal(session).status());
      expect(status.grant_id).toBe(visible.grant_id);
      expect(Date.parse(status.expires_at)).toBeGreaterThan(Date.parse(visible.expires_at));
      expect(await foregroundRenewal(session).continueAfterClick(visible, controller.signal)).toBe("changed");
      // 旧安装只剩入口，没有原公开申请。此时不能提示成功、要求重建密钥或调用系统。
      await g.shift();
      const now = CliRenewActiveSchema.parse(await foregroundRenewal(session).status());
      expect(await foregroundRenewal(session).continueAfterClick(now, controller.signal)).toBe("web");
      expect(calls.filter((c) => c === "renew.challenge")).toHaveLength(3);
      expect(calls.filter((c) => c === "renew.confirm")).toHaveLength(1);

      // 通过提醒的实际按钮状态和原通道进入挑战。仅系统验证使用隔离签名。
      // 书目组在写入后丢回执，纵使写作机已更新，客户端也不能提示已成功。
      const views: (Notice | undefined)[] = [];
      let click: (action: Decision) => void = () => undefined;
      const stamps = new Set<number>();
      const reminder = new Reminder(now.expires_at, {
        channel: (signal) => ({
          status: () => foregroundRenewal(session).status(),
          continueAfterClick: (visible) => {
            return confirmOriginal(
              (fn) => fn(wire),
              visible,
              key,
              signal,
              (_key, data) =>
                Promise.resolve(Buffer.from(g.signer.sign(data.toString("base64url")), "base64url"))
            );
          }
        }),
        claim(mark) {
          if (stamps.has(mark)) return false;
          stamps.add(mark);
          return true;
        },
        display(view, next) {
          views.push(view);
          click = next;
        },
        deadline: () => undefined,
        failed() {
          throw new Error("提醒未完成");
        }
      });
      try {
        const prior = await g.state();
        reminder.tick();
        await reminder.settle();
        expect(views.at(-1)?.kind).toBe("offer");
        click("continue");
        await reminder.settle();
        expect(calls.filter((c) => c === "renew.challenge")).toHaveLength(3);
        click("open");
        await reminder.settle();
        expect(views.at(-1)).toMatchObject({ kind: "review", current: { scope, grant_id: now.grant_id } });
        expect(await g.state()).toEqual(prior);
        const accept = click;
        accept("continue");
        accept("continue");
        await reminder.settle();
        expect(calls.filter((c) => c === "renew.challenge")).toHaveLength(4);
        expect(calls.filter((c) => c === "renew.confirm")).toHaveLength(2);
        const after = await g.state();
        expect(after.full).toBe(true);
        expect(Date.parse(after.deadline)).toBeGreaterThan(Date.parse(prior.deadline));
        if (lose) {
          expect(views.at(-1)?.kind).toBe("unknown");
          expect(views.some((view) => view?.kind === "updated")).toBe(false);
        } else expect(views.at(-1)).toEqual({ kind: "updated", until: Date.parse(after.deadline) });
        reminder.tick(true);
        await reminder.settle();
        expect(views.at(-1)).toBeUndefined();
        expect(await g.state()).toEqual(after);
        expect(calls.filter((c) => c === "renew.confirm")).toHaveLength(2);
      } finally {
        reminder.end();
        await reminder.settle();
      }
    } finally {
      controller.abort();
      secret.fill(0);
      rmSync(root, { recursive: true, force: true });
    }
  }
);
