/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：真实 API 与跨进程客户端核对八小时创作委托、租户归属、网页过期和撤销。
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { build } from "esbuild";
import { it, expect } from "vitest";
import { z } from "zod";
import { permitActivation } from "../../apps/api/src/cli/activation.ts";
import { listenCliTransport } from "../../apps/api/src/cli/transport.ts";
import { privateVault, testVaultAvailable } from "../../scripts/native-check/keyring.ts";
import { encode, receipt, installPath, digest } from "../../scripts/native/package.ts";
import { fileHash } from "../../scripts/native/files.ts";
import { verifyRevoked } from "../../scripts/cross-machine/workbench-evidence.ts";
import { sampleDevice } from "../scripts/device-sample.ts";
import { openCliFixture, revokeSingle } from "./cli-fixture.ts";
import { grantKey, originHeaders } from "./cli-session-fixture.ts";

async function bundle(exe: string) {
  await build({
    entryPoints: [join(import.meta.dirname, "cli-period-child.ts")],
    platform: "node",
    bundle: true,
    format: "esm",
    outfile: exe + ".mjs",
    banner: { js: 'import {createRequire} from "node:module";const require=createRequire(import.meta.url)' },
    plugins: [
      {
        name: "period-test",
        setup(b) {
          b.onResolve({ filter: /^\.\/ssh\.ts$/ }, (args) =>
            args.importer.endsWith("/native/session.ts")
              ? { path: join(import.meta.dirname, "cli-period-bridge.ts") }
              : undefined
          );
        }
      }
    ]
  });
  copyFileSync(exe + ".mjs", exe);
}
async function activateFixture(path: string, fingerprint: string, test: object, activate: object) {
  const c = connect(path);
  const lines = createInterface({ input: c })[Symbol.asyncIterator]();
  try {
    c.write(fingerprint + "\n");
    for (const frame of [test, activate]) {
      c.write(JSON.stringify(frame) + "\n");
      const line = await lines.next();
      if (line.done) throw new Error("设备测试提前结束");
      const response: unknown = JSON.parse(line.value);
      expect(response).toMatchObject(frame === test ? { data: { v: 2 } } : { data: { activated: true } });
    }
  } finally {
    c.destroy();
  }
}
function client(dir: string, env: NodeJS.ProcessEnv) {
  const pids = new Set<number>();
  async function call(
    op: "login" | "context" | "request_access" | "read_book",
    id?: string
  ): Promise<unknown> {
    const child = spawn(process.execPath, ["v1.4.2/narrative-maestro.mjs"], {
      cwd: dir,
      env,
      timeout: 14000,
      stdio: ["pipe", "pipe", "ignore"]
    });
    if (child.pid) pids.add(child.pid);
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (x: string) => {
      out += x;
    });
    const end = once(child, "close");
    child.stdin.end(JSON.stringify({ op, id }));
    const exit: unknown = (await end)[0];
    expect(exit).toBe(0);
    return JSON.parse(out) as unknown;
  }
  return { call, pids };
}

it.runIf(process.platform === "linux" && testVaultAvailable())(
  "八小时创作委托跨进程读取，网页过期保留，主动撤权失效，错租户拒绝",
  async () => {
    const f = await openCliFixture();
    const dir = mkdtempSync(join(tmpdir(), "nm-period-")),
      vault = privateVault(dir);
    const path = join(dir, "cli.sock");
    const { device: d, test, activate, answer, request, entry_id } = sampleDevice(undefined, true);
    try {
      const server = await listenCliTransport(f.cliService, {
        path,
        registry: () => ({ transportUid: process.getuid?.() ?? -1, devices: [d] })
      });
      try {
        const a = await f.author(),
          b = await f.author();
        const stop = permitActivation(d.deviceId, () => Promise.resolve(true), {
          tenantId: a.tenantId,
          userId: a.userId,
          loginDigest: createHash("sha256").update(a.token).digest("hex")
        });
        try {
          await activateFixture(path, d.fingerprint, test, activate);
        } finally {
          stop();
        }
        const exe = installPath(dir, "1.4.2"),
          target = {
            kind: "ssh" as const,
            device_id: d.deviceId,
            name: answer.data.writer_name,
            host: answer.data.host,
            port: answer.data.port,
            host_key: answer.data.host_key,
            account: answer.data.account
          };
        await bundle(exe);
        mkdirSync(join(dir, "devices", d.deviceId), { recursive: true });
        writeFileSync(join(dir, "devices", d.deviceId, "request.json"), request.raw, { mode: 0o600 });
        writeFileSync(
          join(dir, receipt),
          encode({
            path: exe,
            entry: { entry_id, assistant: "antigravity", target },
            package: {
              version: "1.4.2",
              platform: "linux",
              arch: "x64",
              protocol: 2,
              files: { "narrative-maestro": fileHash(exe), "NOTICE.txt": digest("") }
            }
          }),
          { mode: 0o600 }
        );
        const { call, pids } = client(dir, {
          ...(await vault.start()),
          FIXSOCK: path,
          FIXDEVICE: d.fingerprint
        });
        const headers = { ...originHeaders, "X-Maestro-Version": "3" };
        for (const mode of ["revoke", "expire"]) {
          // 原申请进程已退出。既保留按原委托读取，也覆盖从未查过申请号的单书恢复。
          const byBook = mode === "expire";
          const p = z
            .object({ session_id: z.uuidv7(), pair_code: z.string() })
            .parse(byBook ? await call("request_access", a.project) : await call("login"));
          const body = {
            ...p,
            question: "核对线索",
            chapter_id: a.chapter,
            materials: [{ kind: "draft", id: a.chapter, revision: 2 }],
            allow: [],
            expected_grant_id: null,
            period: { hours: 8 }
          };
          const wrong = await f.web(
            b,
            b.grants,
            { ...body, chapter_id: b.chapter, materials: [{ kind: "draft", id: b.chapter, revision: 2 }] },
            grantKey(),
            headers
          );
          expect(wrong.status).toBe(401);
          expect(wrong.body).toHaveProperty("error_code", "cli.grant_invalid");
          const r = await f.web(a, a.grants, body, grantKey(), headers);
          expect(r.status).toBe(201);
          const gid = z.object({ data: z.object({ grant_id: z.uuid() }) }).parse(r.body).data.grant_id;
          const [g] =
            await f.admin`select period_kind as kind,expires_at-created_at=interval '8 hours' as eight from cli_grants where id=${gid}`;
          expect(g).toMatchObject({ kind: "creation", eight: true });
          const read = async (useBook = false) => {
            const x = useBook ? await call("read_book", a.project) : await call("context", p.session_id);
            expect(
              z.object({ materials: z.tuple([z.object({ text: z.literal("只在原稿可见") })]) }).safeParse(x)
                .success
            ).toBe(true);
          };
          if (byBook)
            expect(await call("read_book", b.project)).toHaveProperty("error_code", "cli.grant_invalid");
          await read(byBook);
          await read();
          if (mode === "revoke") {
            const url = z.string().parse(process.env["APP_DATABASE_URL"]);
            const author = {
              tenant: a.tenantId,
              account: a.userId,
              book: { project: a.project, chapter: a.chapter, revision: 2 }
            };
            await expect(verifyRevoked(url, author)).rejects.toThrow("隔离测试断言未满足");
            await revokeSingle(f, a, gid);
            await verifyRevoked(url, author);
            await expect(
              verifyRevoked(url, { ...author, tenant: b.tenantId, account: b.userId })
            ).rejects.toThrow("隔离测试断言未满足");
            expect(await call("context", p.session_id)).toHaveProperty("error_code", "cli.grant_invalid");
          } else {
            await f.admin`update sessions set expires=now()-interval '1 minute' where user_id=${a.userId}`;
            const page = await f.web(a, a.grants, undefined, undefined, headers);
            expect(page.status).toBe(401);
            await read();
            await f.admin`delete from sessions where user_id=${a.userId}`;
            await read();
          }
        }
        expect(pids.size).toBe(10);
      } finally {
        await server.close();
      }
    } finally {
      await Promise.allSettled([vault.close(), f.close()]).then((rows) => {
        rmSync(dir, { recursive: true, force: true });
        for (const row of rows) if (row.status === "rejected") throw row.reason;
      });
    }
  },
  60000
);
