/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅供 Linux 停止回归的普通进程，用两个一次性回环监听模拟独立 API 与 Web 进程组。
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import { watchTermination } from "../../scripts/cross-machine/batch-lifetime.ts";
import { supervise } from "../../scripts/cross-machine/workbench-service.ts";
import { runEditor } from "../../scripts/cross-machine/workbench-stages.ts";
import { link } from "../../scripts/cross-machine/live-link.ts";
import { guard } from "../../scripts/cross-machine/lab.ts";

const listener = `
 const server=require("node:net").createServer(s=>s.destroy());
 setTimeout(()=>process.exit(2),15000).unref();
 process.once("SIGTERM",()=>server.close(()=>setTimeout(()=>process.exit(Number(process.argv[1])),150)));
 server.listen(0,"127.0.0.1",()=>console.log(server.address().port));
`;
async function start(api: boolean) {
  const child = spawn(process.execPath, ["-e", listener, api ? "0" : "143"], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
    env: { NODE_ENV: "test" }
  });
  const chunk: unknown = (await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) }))[0];
  guard(Buffer.isBuffer(chunk));
  const port = Number(chunk.toString());
  return { port, close: supervise(child, port, api, { NODE_ENV: "test", LLM_PROVIDER: "mock" }) };
}

async function run() {
  guard(process.platform === "linux" && process.argv[2] === "--fixture");
  const stop = new AbortController();
  const unwatch = watchTermination(stop, process.stdin);
  const active = link(new TLSSocket(new Socket()), "12".repeat(12), "b", stop);
  const web = await start(false);
  let launched = 0;
  let paused = false;
  let drained = false;
  try {
    await runEditor(
      {
        start: async () => {
          const api = await start(true);
          launched++;
          console.log(web.port, api.port);
          return Object.assign(
            async () => {
              await api.close();
              drained = true;
            },
            { stopWriter: api.close.stopWriter }
          );
        },
        bindings: () => Promise.resolve(),
        pause: async () => {
          try {
            await active.ack("preview");
          } finally {
            console.log("draining");
          }
        },
        resume: () => Promise.reject(Error()),
        restoreProduction: () => {
          launched++;
          return Promise.resolve();
        }
      },
      stop.signal
    );
  } catch {
    paused = stop.signal.aborted && process.stdin.destroyed && launched === 1 && drained;
  } finally {
    await web.close();
    unwatch();
  }
  guard(paused);
  console.log("held");
  process.exitCode = 1;
}
await run();
