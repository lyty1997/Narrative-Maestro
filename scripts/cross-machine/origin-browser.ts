/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：Linux 原站与环境检查共用 Playwright 锁定版本的 Firefox，禁止关闭内容沙箱。
 */
import { firefox } from "playwright-core";
import type { Stats } from "node:fs";
import { guard } from "./lab.ts";

export function registrarReady(
  socket: Pick<Stats, "isSocket" | "uid" | "gid" | "mode"> | undefined,
  gid: number
) {
  if (!socket) return false;
  guard(socket.isSocket() && socket.uid === 0 && gid > 0);
  // listen 先创建文件，随后才 chown、chmod。创建瞬间还不能开始配对。
  return socket.gid === gid && (socket.mode & 0o777) === 0o660;
}

export function launchOriginBrowser(managed = false) {
  if (process.platform !== "linux" || !process.getuid?.() || process.env["MOZ_DISABLE_CONTENT_SANDBOX"]) {
    throw Error("请在启用浏览器沙箱的 Linux 普通账号下检查原站");
  }
  // 批次执行器自己接管信号。Playwright 默认 SIGINT 处理会直接退出父进程。
  return firefox.launch({
    headless: true,
    ...(managed && { handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })
  });
}
