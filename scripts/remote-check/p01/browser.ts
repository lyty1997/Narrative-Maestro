/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：P01 通过系统 URL 关联打开同源双页和异端口对照，完成或超时自动回收。
 */

import { execFile } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { promisify } from "node:util";
import type { Source } from "./channel.ts";
import { gateway } from "./gateway.ts";

export async function verifyDesktop(source: Source): Promise<void> {
  if (process.platform !== "win32") throw Error();
  let logins = 0,
    streams = 0;
  let samples = 0;
  const rendered = new EventEmitter();
  const counted: Source = async function* (request) {
    if (request.route === "login") logins++;
    let denied = false;
    for await (const line of source(request)) {
      denied = line === "DENIED";
      yield line;
    }
    if (request.route === "events" && !denied) streams++;
    if (request.route === "sample" && !denied) samples++;
  };
  const entry = await gateway(counted, undefined, (path) => {
    if (streams === (path === "/start" ? 1 : 2)) rendered.emit(path);
  });
  const isolated: Source = async function* (request) {
    if (request.token !== "-" || request.route === "login") throw Error();
    for await (const line of source(request)) {
      if (request.route === "sample" && line === "DENIED") rendered.emit("isolated");
      yield line;
    }
  };
  let other: Awaited<ReturnType<typeof gateway>> | undefined;
  try {
    other = await gateway(isolated, entry.id);
    for (const [site, suffix, event] of [
      [entry, "/start", "/start"],
      [other, "/check", "isolated"],
      [entry, "/check", "/check"]
    ] as const) {
      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort();
      }, 60000);
      try {
        const open = promisify(execFile)(
          "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            "Start-Process -FilePath $env:NM_P01_LOCAL_PAGE -ErrorAction Stop"
          ],
          {
            windowsHide: true,
            timeout: 15000,
            env: { ...process.env, NM_P01_LOCAL_PAGE: site.origin + suffix }
          }
        );
        await Promise.all([open, once(rendered, event, { signal: controller.signal })]);
        console.log(event, "observed");
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    }
    if (logins !== 1 || samples !== 2 || streams !== 2) throw Error();
  } finally {
    await Promise.all([entry.close(), other?.close()]);
  }
  console.log("desktop: 1 login / 2 samples / 2 streams / alternate port denied / listeners closed");
}
