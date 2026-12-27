/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：托盘按当前登记核实作品授权。配对沿用设备协议，网页入口由单独子进程持有。
 */

import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { CLI_REQUEST_MS } from "@narrative-maestro/shared";
import { discover } from "../../packages/core/src/pairing/discovery.ts";
import { endpoint } from "../../packages/core/src/pairing/endpoint.ts";
import { authenticate, hasPendingAnswer } from "./auth.ts";
import { sharedBookSessions } from "./delegation.ts";
import { desktop, DisplayError } from "./desktop.ts";
import { installed, requireCurrent } from "./files.ts";
import { resume } from "./independent.ts";
import type { Registration } from "./package.ts";
import { sharedDevice } from "./shared-device.ts";
import { openWorkbench } from "./web-gateway.ts";
import { verifyConnection } from "./wizard.ts";

export async function workbenchProcess(row: Registration) {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
    process.stdin
      .once("end", done)
      .once("error", () => {
        done();
      })
      .resume();
    process.stdout.once("error", () => {
      done();
    });
  });
  try {
    const site = await openWorkbench(dirname(dirname(row.path)), resolve);
    try {
      requireCurrent(row);
      process.stdout.write(site.origin + "\n");
      await promise;
    } finally {
      await site.close();
    }
    return 0;
  } finally {
    process.stdin.destroy();
  }
}

async function launch(row: Registration, signal: AbortSignal) {
  const child = spawn(row.path, ["__workbench"], {
    cwd: dirname(row.path),
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"]
  });
  const lines = createInterface({ input: child.stdout });
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => {
      lines.close();
      resolve();
    })
  );
  const ready = once(lines, "line", { signal });
  child.once("error", () => {
    lines.close();
  });
  child.stdin.on("error", () => {
    lines.close();
  });
  const stop = async () => {
    child.stdin.end();
    await closed;
  };
  try {
    const result = await Promise.race([ready, closed]);
    const url: unknown = result?.[0];
    if (typeof url !== "string" || !/^http:\/\/nm-[a-f0-9]{32}\.localhost:[0-9]{1,5}$/u.test(url))
      throw Error();
    signal.throwIfAborted();
    requireCurrent(row);
    return { url: url + "/projects", stop, closed };
  } catch {
    await stop();
    throw new DisplayError("无法打开工作台。请核对设备登记和写作机服务，再重试。");
  }
}

async function books(row: Registration, signal: AbortSignal) {
  const list: string[] = [];
  for (const id of sharedBookSessions(row)) {
    signal.throwIfAborted();
    const status = await resume(row, { session_id: id, command: { op: "status" } }, signal);
    if ("error_code" in status) {
      if (status.error_code === "cli.grant_invalid") continue;
      throw Error();
    }
    if (!("scope" in status) || status.scope !== "project" || !("binding" in status)) throw Error();
    if (Date.parse(status.expires_at) <= Date.now()) continue;
    const labels = { discussion: "讨论", draft: "整章候选稿", review_note: "审阅意见" };
    const rights = [...(status.director_chat ? ["主会话"] : []), ...status.allow.map((k) => labels[k])];
    list.push(
      status.title.replace(/\s+/gu, " ") + " · " + status.project_id.slice(-6),
      rights.join("、") || "只读",
      status.expires_at
    );
  }
  requireCurrent(row);
  return list;
}
export async function manageDesktop(initial: Registration) {
  let current = initial;
  let gateway: Awaited<ReturnType<typeof launch>> | undefined;
  async function close() {
    await gateway?.stop();
    gateway = undefined;
  }
  try {
    return await desktop("home", async ([op, host, code], signal) => {
      if (op === "close") {
        await close();
        return ["closed"];
      }
      try {
        requireCurrent(current);
      } catch {
        await close();
        throw new DisplayError("登记已变化，请退出管理并重新打开已安装的程序。");
      }
      const target = current.entry.target;
      const limit = AbortSignal.any([signal, AbortSignal.timeout(CLI_REQUEST_MS)]);
      if (op === "discover")
        return ["addresses", ...(await discover(signal)).filter((x) => x.port === 43627).map((x) => x.host)];
      if (op === "pending") return [hasPendingAnswer(current) ? "pending" : "none"];
      if (op === "recover") {
        await close();
        if ((await authenticate(current, signal, true, "recover")) !== 0)
          throw new DisplayError("原申请仍未核实。可稍后重试。确认已失效后再使用新码。");
        current = installed(initial.path);
        return ["paired"];
      }
      if (op === "pair") {
        const address = endpoint.safeParse({ host: host?.trim().replace(/:43627$/u, ""), port: 43627 });
        if (!address.success || !code) throw new DisplayError("填写写作机的私网 IPv4 地址和八位配对码。");
        await close();
        const result = await authenticate(current, signal, !!target || hasPendingAnswer(current), {
          address: address.data,
          readCode: () => Promise.resolve(code)
        });
        if (result !== 0)
          throw new DisplayError(
            result === 2
              ? "请填写网页上的八位配对码。"
              : "配对未完成，请核对配对窗口、地址和新码后重试。已保留原目标。"
          );
        current = installed(initial.path);
        return ["paired"];
      }
      if (target?.kind !== "ssh" || !sharedDevice(current)) return [target ? "legacy" : "empty"];
      try {
        await verifyConnection(current, limit);
      } catch {
        await close();
        throw new DisplayError("连接未核实。请检查网络、设备和写作机服务，再刷新。原配对已保留。");
      }
      if (op === "open") {
        if (!gateway) {
          const running = await launch(current, limit);
          gateway = running;
          void running.closed.then(() => {
            if (gateway === running) gateway = undefined;
          });
        }
        return ["opened", gateway.url];
      }
      if (op !== "refresh") throw Error();
      const device = [target.name, target.device_id.slice(-6)];
      try {
        return ["online", ...device, ...(await books(current, limit))];
      } catch {
        requireCurrent(current);
        limit.throwIfAborted();
        return ["unknown", ...device];
      }
    });
  } finally {
    await close();
  }
}
