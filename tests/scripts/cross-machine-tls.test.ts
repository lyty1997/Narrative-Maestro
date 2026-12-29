/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：生成一次性证书，以不同验证时刻在隔离回环完成双向 TLS 和失败对照。
 */
import { execFile } from "node:child_process";
import { once } from "node:events";
import type { Socket as NetSocket } from "node:net";
import { createServer as tlsServer } from "node:tls";
import { expect, it } from "vitest";
import { clientIdentity } from "../../scripts/cross-machine/client-identity.ts";
import { serverIdentity } from "../../scripts/cross-machine/server-identity.ts";
import { certificateDelay, peer, pin, tlsPolicy } from "../../scripts/cross-machine/live-link.ts";

const run = "12".repeat(12);
const ip = "127.0.0.1";
type Leaf = ReturnType<typeof serverIdentity>;
// Linux 的两个进程有同一系统时间。仅给 OpenSSL 验证端指定本次验签时刻，保留证书、IP 和
// TLS 版本验证。匿名内存文件只在子进程内使用，进程退出即回收，不将私钥放入 argv 或磁盘。
const verify = `
import json, os, sys
cert, key, ca = json.loads(sys.stdin.readline())
def memory(value):
    fd = os.memfd_create("nm-test",0)
    os.write(fd,value.encode("ascii"))
    os.lseek(fd,0,0)
    return "/proc/self/fd/"+str(fd)
os.execv("/usr/bin/openssl",["openssl","s_client","-quiet","-no_ign_eof","-tls1_3",
    "-connect","127.0.0.1:"+sys.argv[1],"-verify_return_error",
    "-verify_ip",sys.argv[3],"-attime",sys.argv[2],
    "-cert",memory(cert),"-key",memory(key),"-CAfile",memory(ca),
    "-no-CApath","-no-CAstore"])
`;
function client(port: number, subject: Leaf, ca: string, at: number, address: string) {
  return new Promise<{ ok: boolean; code?: number }>((resolve, reject) => {
    const proc = execFile(
      "/usr/bin/python3",
      ["-I", "-c", verify, String(port), String(Math.floor(at / 1000)), address],
      { timeout: 6500, maxBuffer: 16384, encoding: "utf8" },
      (err, out, diagnostic) => {
        if (err && (err.killed || err.code !== 1)) {
          reject(Error("验签程序异常退出，无法确认拒绝原因"));
          return;
        }
        const code = /verify error:num=(\d+):/u.exec(diagnostic)?.[1];
        resolve({ ok: !err && out === "accepted", ...(code ? { code: Number(code) } : {}) });
      }
    );
    proc.stdin?.on("error", () => proc.kill());
    proc.stdout?.once("data", () => {
      proc.stdin?.end();
    });
    proc.stdin?.write(JSON.stringify([subject.cert, subject.key, ca]) + "\n");
  });
}

async function handshake(server: Leaf, expected: Leaf, when: number, actual = expected, address = ip) {
  let accepted = false;
  let rejection: unknown;
  const sockets = new Set<NetSocket>();
  const listener = tlsServer(
    { ...tlsPolicy, ...server, ca: expected.cert, requestCert: true, handshakeTimeout: 3000 },
    (socket) => {
      try {
        accepted = peer(socket, ip) === pin(expected.cert);
        socket.write(accepted ? "accepted" : "denied");
        socket.resume();
      } catch {
        socket.destroy();
      }
    }
  );
  // TLS 1.3 的服务端拒绝可能在客户端只呈现 EOF，必须核对拒绝方的实际验签结果。
  listener.on("tlsClientError", (_error, socket) => {
    const cause: unknown = socket.authorizationError;
    rejection = cause instanceof Error && "code" in cause ? cause.code : cause;
  });
  listener.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
    s.on("error", () => s.destroy());
  });
  try {
    listener.listen(0, ip);
    await once(listener, "listening");
    const local = listener.address();
    if (!local || typeof local === "string") throw Error("未绑定回环临时端口");
    const result = await client(local.port, actual, server.cert, when, address);
    return { accepted, ...result, ...(typeof rejection === "string" ? { rejection } : {}) };
  } finally {
    for (const s of sockets) s.destroy();
    if (listener.listening)
      await new Promise<void>((resolve) =>
        listener.close(() => {
          resolve();
        })
      );
  }
}

const linux = process.platform === "linux";
it.skipIf(!linux && process.platform !== "win32").each([-48, 0, 48])(
  "验证方偏移 %i 小时，按对方样本签发短期证书",
  async (hours) => {
    const origin = Date.now(),
      desktop = origin + hours * 3600_000;
    if (!linux) {
      const c = clientIdentity("a", String(desktop));
      try {
        expect(certificateDelay(c.cert, desktop, desktop + 1234)).toBe(0);
      } finally {
        c.bundle.fill(0);
      }
      return;
    }
    const service = serverIdentity(run, ip, String(desktop));
    const author = serverIdentity(run, ip, String(origin));
    expect(certificateDelay(service.cert, desktop, desktop + 1234)).toBe(0);
    expect(certificateDelay(author.cert, origin, origin + 1234)).toBe(0);
    expect(await handshake(service, author, desktop)).toEqual({ accepted: true, ok: true });
    if (hours) {
      // 旧算法在签发机的墙钟上生成叶证书，验证机看到的证书尚未生效或已经过期。
      expect(() => certificateDelay(service.cert, origin, origin)).toThrow();
      const local = serverIdentity(run, ip, String(origin));
      expect(await handshake(local, author, desktop)).toEqual({
        accepted: false,
        ok: false,
        code: hours > 0 ? 10 : 9
      });
    }
  },
  20000
);

it.skipIf(!linux)(
  "双向验签拒绝过期、尚未生效、地址错误或非本轮的客户端",
  async () => {
    const now = Date.now(),
      span = 48 * 3600000;
    const sign = (at: number) => serverIdentity(run, ip, String(at));
    const service = sign(now),
      author = sign(now);
    const refused = { accepted: false, ok: false };
    // OpenSSL X509_V_ERR_IP_ADDRESS_MISMATCH / CERT_HAS_EXPIRED / CERT_NOT_YET_VALID
    expect(await handshake(service, author, now, author, "127.0.0.2")).toEqual({ ...refused, code: 64 });
    expect(await handshake(service, author, now, sign(now))).toEqual({
      ...refused,
      rejection: "DEPTH_ZERO_SELF_SIGNED_CERT"
    });
    for (const jump of [span, -span]) {
      expect(() => certificateDelay(service.cert, now, now + jump)).toThrow();
      expect(await handshake(service, author, now + jump)).toEqual({ ...refused, code: jump > 0 ? 10 : 9 });
      expect(await handshake(service, sign(now + jump), now)).toEqual({
        ...refused,
        rejection: jump > 0 ? "CERT_NOT_YET_VALID" : "CERT_HAS_EXPIRED"
      });
    }
  },
  30000
);
