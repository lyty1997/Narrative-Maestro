/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证真实工作台上下文、设密、会话轮换、跨账号拒绝和复用原登录流程。
 */

import { createHash, randomBytes } from "node:crypto";
import crypto from "node:crypto";
import { it, expect } from "vitest";
import { z } from "zod";
import { createUuidV7, WEB_REF, WEB_ME, WEB_CSRF, WEB_LOGIN, WEB_LOGOUT } from "@narrative-maestro/shared";
import { authorRoute } from "../../apps/api/src/cli/web-adapter.ts";
import { openWebChannel } from "../../apps/api/src/cli/web-channel.ts";
import { openCliFixture } from "./cli-fixture.ts";
import { device, entry } from "./cli-session-fixture.ts";

it.skipIf(typeof crypto.argon2 !== "function")(
  "工作台登录只消费本设备归属的一次性设置码，换号并可重新登录",
  async () => {
    const f = await openCliFixture();
    try {
      const a = await f.author();
      const d = await device(f, "Windows", entry("codex", "independent"));
      const hash = (x: string) => createHash("sha256").update(x).digest("hex");
      await f.admin`SELECT public.cli_bind_device_account(${d.deviceId},${a.tenantId},${a.userId},${hash(a.token)})`;
      const setup = randomBytes(16).toString("base64url");
      const password = randomBytes(20).toString("hex");
      const email = z
        .email()
        .parse((await f.admin`SELECT email FROM users WHERE id=${a.userId}`)[0]?.["email"]);
      await f.admin`SELECT * FROM public.issue_author_setup(${a.tenantId},${a.userId},null,${hash(setup)})`;
      const ctl = new AbortController();
      const binding = {
        device: d.deviceId,
        account: a.userId,
        tenant: a.tenantId,
        fingerprint: "fixture-" + d.deviceId,
        instance: "trial",
        generation: "1"
      };
      const channel = await openWebChannel(
        { operation_id: createUuidV7(), origin_id: "a".repeat(32), local_port: 12345 },
        ctl.signal,
        () => Promise.resolve(binding),
        [
          authorRoute("GET", f.browser.fetch, f.browser.session),
          authorRoute("POST", f.browser.fetch, f.browser.session)
        ]
      );
      const call = async (path: string, ref = "", csrf = "", input?: object) => {
        const method = input ? "POST" : "GET";
        const out = { status: 0, ref: "", body: "" };
        await channel.deliver(
          channel.reply.channel_id,
          method,
          path,
          ctl.signal,
          (chunk) => {
            out.body += Buffer.from(chunk).toString();
            return Promise.resolve();
          },
          {
            trace: createUuidV7(),
            input: {
              channel,
              path,
              method,
              headers: { [WEB_REF]: ref, "x-csrf-token": csrf },
              body: Buffer.from(input ? JSON.stringify(input) : "")
            },
            respond(status, h) {
              out.status = status;
              out.ref = h[WEB_REF] ?? "";
              expect(h["set-cookie"]).toBeUndefined();
            }
          }
        );
        return out;
      };
      const csrf = (body: string) =>
        z.object({ data: z.object({ csrf_token: z.string() }) }).parse(JSON.parse(body)).data.csrf_token;
      const login = async (body: object) => {
        const anon = await call(WEB_CSRF);
        const r = await call(WEB_LOGIN, anon.ref, csrf(anon.body), body);
        expect(r.ref).not.toBe(anon.ref);
        expect((await call(WEB_ME, anon.ref)).status).toBe(401);
        return r;
      };
      const rejected = await call(WEB_LOGIN, "", "", { email, password, setup_code: setup });
      expect(rejected.status).toBe(403);
      expect(JSON.parse(rejected.body)).toMatchObject({ error_code: "auth.csrf_invalid" });
      expect((await login({ email: "different@example.test", password, setup_code: setup })).status).toBe(
        401
      );
      const ok = await login({ email, password, setup_code: setup });
      expect(ok.status).toBe(200);
      expect((await call(WEB_ME, ok.ref)).status).toBe(200);
      const check =
        await f.admin`SELECT setup_digest IS NULL AND password_digest IS NOT NULL AS consumed FROM web_author_credentials WHERE user_id=${a.userId}`;
      expect(check[0]?.["consumed"]).toBe(true);
      expect((await login({ email, password, setup_code: setup })).status).toBe(401);
      expect((await call(WEB_LOGOUT, ok.ref, "", {})).status).toBe(403);
      expect((await call(WEB_ME, ok.ref)).status).toBe(200);
      const token = csrf((await call(WEB_CSRF, ok.ref)).body);
      expect((await call(WEB_LOGOUT, ok.ref, token, {})).status).toBe(200);
      expect((await call(WEB_ME, ok.ref)).status).toBe(401);
      expect((await login({ email, password })).status).toBe(200);
      channel.close();
    } finally {
      await f.close();
    }
  }
);
