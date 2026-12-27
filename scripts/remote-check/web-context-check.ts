/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用隔离 Chrome 和合成账号联验通道、回环网关、Worker 轮换与断线，不接触作者登录。
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { openWebChannel, type WebChannel } from "../../apps/api/src/cli/web-channel.ts";
import { WebContexts } from "../../apps/api/src/cli/web-contexts.ts";
import { listenWorkbench, bindLoopback, type LocalListener } from "../native/web-listener.ts";

const worker = `
let ref,csrf,closed=false,queue=Promise.resolve();
function stop(){closed=true;ref=csrf=undefined;}
async function run(action){
  if(closed)return "offline";
  if(action==="login" && !ref){
    if(await run("csrf")!=="ok")return "denied";
  }
  const headers={"X-Fixture":"yes"};
  if(ref)headers["X-Maestro-Web-Session"]=ref;
  const post=action==="login"||action==="logout";
  if(post)headers["X-CSRF-Token"]=csrf;
  const res=await fetch("/"+action,{headers,credentials:"omit",redirect:"error",cache:"no-store",method:post?"POST":"GET",signal:AbortSignal.timeout(5000)});
  if(closed)return "offline";
  if(!res.ok){ref=csrf=undefined;return "denied";}
  if(action==="csrf"||action==="login"){
    const next=res.headers.get("X-Maestro-Web-Session");
    if(!next||ref===next)throw Error();
    const data=await res.json();
    if(closed)return "offline";
    ref=next;
    csrf=data.csrf_token;
  }
  if(action==="logout")ref=csrf=undefined;
  return "ok";
}
const connected=fetch("/alive",{credentials:"omit",redirect:"error",headers:{"X-Fixture":"yes"}})
  .then(response=>{
    if(!response.ok)throw Error();
    response.text().then(stop,stop);
  }).catch(stop);
self.onconnect=({ports:[port]})=>{
  port.onmessage=({data})=>{
    if(!["login","read","logout","state"].includes(data))return;
    queue=queue.then(async()=>{
      await connected;
      const result=data==="state"?(closed?"offline":"online"):await run(data);
      port.postMessage(result);
    }).catch(()=>{stop();port.postMessage("offline");});
  };
};
`;
const key = () => randomBytes(32).toString("base64url");
const owner = {
  instance: "sample",
  device: "virtual",
  fingerprint: "test",
  account: "synthetic",
  tenant: "trial",
  generation: "1"
};

async function fixture(label?: string) {
  const link = new AbortController();
  let channel: WebChannel | undefined,
    contexts: WebContexts | undefined,
    logins = 0,
    reads = 0;
  const serve: Parameters<typeof listenWorkbench>[0] = async (req, res, site, signal) => {
    const path = req.url;
    const origin = site.origin;
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; connect-src 'self'; worker-src 'self'; frame-ancestors 'none'"
    );
    if (path === "/" && req.method === "GET") {
      res
        .writeHead(200, { "Content-Type": "text/html" })
        .end('<!doctype html><title>Isolated</title><script src="/app.js"></script>');
      return;
    }
    if (req.headers["sec-fetch-site"] !== "same-origin") {
      res.writeHead(403).end();
      return;
    }
    if (path === "/app.js" || path === "/worker.js") {
      res
        .writeHead(200, { "Content-Type": "text/javascript" })
        .end(
          path === "/app.js"
            ? 'const w=new SharedWorker("/worker.js"); w.port.start(); globalThis.fixture=w.port;'
            : worker
        );
      return;
    }
    if (
      !channel ||
      !contexts ||
      channel.signal.aborted ||
      req.headers["x-fixture"] !== "yes" ||
      req.headers.cookie ||
      req.method !== (path === "/login" || path === "/logout" ? "POST" : "GET")
    ) {
      res.writeHead(403).end();
      return;
    }
    if (path === "/alive") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.write("1");
      const end = AbortSignal.any([signal, channel.signal]);
      if (!end.aborted) await once(end, "abort");
      res.end();
      return;
    }
    const ref = req.headers["x-maestro-web-session"] ?? "",
      csrf = req.headers["x-csrf-token"] ?? "";
    if (typeof ref !== "string" || typeof csrf !== "string") {
      res.writeHead(403).end();
      return;
    }
    if (path === "/csrf" || path === "/login") {
      const result =
        path === "/csrf"
          ? contexts.start(origin, key())
          : await contexts.login(origin, ref, csrf, () => {
              logins++;
              return Promise.resolve({ ...owner, session: key(), csrf: key() });
            });
      if (!result) {
        res.writeHead(401).end();
        return;
      }
      res
        .writeHead(200, { "Content-Type": "application/json", "X-Maestro-Web-Session": result.reference })
        .end(JSON.stringify({ csrf_token: result.csrf }));
      return;
    }
    if (path === "/logout") {
      res.writeHead(contexts.logout(origin, ref, csrf) ? 204 : 401).end();
      return;
    }
    const author = contexts.read(origin, ref);
    if (path !== "/read" || !author) {
      res.writeHead(401).end();
      return;
    }
    await channel.deliver(
      channel.reply.channel_id,
      "GET",
      path,
      AbortSignal.any([signal, author.signal]),
      (bytes) => {
        reads++;
        res.write(bytes);
        return Promise.resolve();
      }
    );
    res.end();
  };
  const site = await (label ? bindLoopback(label, serve) : listenWorkbench(serve));
  try {
    channel = await openWebChannel(
      { origin_id: site.id, local_port: site.port, operation_id: "01a2ab5c-f5b8-7492-9641-81882a4c052e" },
      link.signal,
      () => Promise.resolve(owner),
      [
        {
          method: "GET",
          path: "/read",
          stream: false,
          async *read() {
            yield await Promise.resolve(Buffer.from("ok"));
          }
        }
      ]
    );
    contexts = new WebContexts(channel);
    return {
      site,
      link,
      counts: () => ({ logins, reads }),
      async close() {
        link.abort();
        await site.close();
      }
    };
  } catch (error) {
    link.abort();
    await site.close();
    throw error;
  }
}

async function visit(ctx: BrowserContext, site: LocalListener): Promise<Page> {
  const page = await ctx.newPage();
  await page.goto(site.origin, { timeout: 10000 });
  return page;
}
async function action(tab: Page, op: string): Promise<string> {
  return tab.evaluate(
    (name) =>
      new Promise<string>((resolve, reject) => {
        const port = Reflect.get(globalThis, "fixture") as MessagePort;
        const timer = setTimeout(() => {
          reject(Error("timeout"));
        }, 8000);
        port.onmessage = (event: MessageEvent<string>) => {
          clearTimeout(timer);
          resolve(event.data);
        };
        port.postMessage(name);
      }),
    op
  );
}
async function run(): Promise<void> {
  const browser = await chromium.launch({ channel: "chrome", headless: true, chromiumSandbox: true });
  const sites: Awaited<ReturnType<typeof fixture>>[] = [];
  try {
    const primary = await fixture();
    sites.push(primary);
    const other = await fixture(primary.site.id);
    sites.push(other);
    const profile = await browser.newContext();
    const a = await visit(profile, primary.site);
    const b = await visit(profile, primary.site);
    const independent = await visit(await browser.newContext(), primary.site);
    const foreign = await visit(profile, other.site);
    assert.equal(await action(a, "login"), "ok");
    assert.equal(await action(b, "read"), "ok");
    assert.equal(await action(independent, "read"), "denied");
    assert.equal(await action(foreign, "read"), "denied");
    assert.equal((await profile.cookies()).length, 0);
    // 人为放入同主机 Cookie，只能看到未登录结果。Worker 必须继续省略 Cookie。
    await profile.addCookies([{ name: "fixture", value: "unrelated", url: primary.site.origin }]);
    const status = await a.evaluate(async () => {
      const res = await fetch("/read", { headers: { "X-Fixture": "yes" } });
      return res.status;
    });
    assert.equal(status, 403);
    assert.equal(await action(a, "read"), "ok");
    assert.equal(await action(foreign, "read"), "denied");
    await profile.clearCookies();
    assert.equal(await action(independent, "login"), "ok");
    assert.equal(await action(b, "logout"), "ok");
    assert.equal(await action(a, "read"), "denied");
    assert.equal(await action(independent, "read"), "ok");
    assert.deepEqual(primary.counts(), { logins: 2, reads: 3 });
    console.log("P06", browser.version(), "rotation / two tabs / other port / independent logout: ok");
    primary.link.abort();
    await independent.waitForFunction(
      async () => {
        const port = Reflect.get(globalThis, "fixture") as MessagePort;
        return new Promise<boolean>((resolve) => {
          port.onmessage = (e: MessageEvent<string>) => {
            resolve(e.data === "offline");
          };
          port.postMessage("state");
        });
      },
      undefined,
      { timeout: 5000 }
    );
    assert.equal(await action(independent, "read"), "offline");
    const next = await fixture();
    sites.push(next);
    assert.equal(await action(await visit(profile, next.site), "read"), "denied");
    console.log("P06 disconnect / restart: ok");
  } finally {
    try {
      await browser.close();
    } finally {
      await Promise.all(sites.map((s) => s.close()));
    }
  }
}
run().catch((e: unknown) => {
  console.error(
    "P06",
    e instanceof Error ? e.name : "failed",
    e instanceof assert.AssertionError ? e.message : ""
  );
  process.exitCode = 1;
});
