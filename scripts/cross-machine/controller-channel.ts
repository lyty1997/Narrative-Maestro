/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：163 只对 164 的专用固定入口打开独立字节通道，双方正常结束后才交付回执。
 */
import { spawn } from "node:child_process";
import { createReadStream, fstatSync, lstatSync, openSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { checkedBytes, directory, sameFile } from "../native/files.ts";
import { digest } from "../native/package.ts";
import { writerAddress } from "./dedicated.ts";
import { guard } from "./lab.ts";
import type { WriterLink } from "./controller-writer.ts";
import { entryLine, entryScope, type EntryScope } from "./managed-service-entry-policy.ts";
import { entryInput, entryOutput } from "./managed-service-entry-envelope.ts";
import {
  controllerAnswer,
  decodeWire,
  header,
  wireInteractive,
  wireRequest,
  workbenchLimit
} from "./managed-service-wire-format.ts";
import { transmitBody, wireBudget, wireReader, wireSequence, writeWire } from "./managed-service-wire-io.ts";
import { whileActive } from "./managed-service-pipe-io.ts";

interface Channel {
  input: Readable;
  output: Writable;
  payload(): Readable;
}

// 非交互请求须先结束写入。写入许可与选版、启动都要保留双向连接到末帧。
export async function exchangeWriterBytes(channel: Channel, ...args: Parameters<WriterLink["exchange"]>) {
  const [frame, parent, answer] = args;
  const windows = wireBudget(parent);
  const { input, output } = channel;
  const parsed = frame.subarray(0, header.length).equals(header) ? decodeWire(frame, wireRequest) : null;
  if (!parsed) entryInput(frame);
  const window = parsed ? windows.request(parsed) : windows.normal;
  const { signal } = window;
  const interactive = !!parsed && wireInteractive(parsed.op);
  guard(interactive === (typeof answer === "function"));
  const source = wireReader(input);
  async function close(active: AbortSignal) {
    const closed = finished(output, { readable: false, cleanup: true, signal: active });
    output.end();
    await closed;
    guard(output.writableFinished);
  }
  windows.normal.check();
  await source.beforeReply(
    windows.normal.signal,
    async (active) => {
      await writeWire(output, frame, active);
      if (!interactive) await close(active);
    },
    interactive ? signal : undefined
  );
  windows.normal.check();
  if (!parsed) {
    const result = await source.line(signal, true);
    await source.end(signal);
    entryOutput(result);
    window.check();
    return result;
  }
  const next = wireSequence(parsed.op);
  for (;;) {
    const line = await source.line(signal);
    const turn = next(line);
    window.check();
    if (turn === "final") {
      if (interactive) await close(signal);
      await source.end(signal);
      window.check();
      return line;
    }
    if (turn === "body") {
      guard(parsed.op === "supply");
      await source.confirmOpen(signal);
      // 接收许可后还要等服务明确允许收件。拒绝或失联时不提前打开本地文件。
      const payload = channel.payload();
      try {
        await transmitBody(wireReader(payload), source, output, parsed.bytes, signal, true, () => {
          signal.throwIfAborted();
        });
      } finally {
        payload.destroy();
      }
      continue;
    }
    guard(answer);
    // 接收与发布各用本次挑战的窗口。签名和同步查询可能阻塞事件循环，不能只依赖定时器。
    const challenge = wireBudget(signal).challenge(parsed.op);
    await source.confirmOpen(challenge.signal);
    challenge.check();
    const value = answer(line);
    decodeWire(value, controllerAnswer);
    challenge.check();
    window.check();
    await source.beforeReply(challenge.signal, (active) => writeWire(output, value, active), signal);
    challenge.check();
  }
}

// 系统配置只提供已核准的专用传送身份。来宾、主机指纹、来源地址和无命令入口均不从任务读取。
export function writerConnection(scope: EntryScope, identity: string, hosts: string) {
  const approved = entryScope.parse(scope);
  entryLine(approved, checkedBytes(identity + ".pub", 2048));
  const pin = checkedBytes(hosts, 2048).toString("utf8").trim().split(/\s+/u);
  guard(pin.length === 3 && pin[0] === writerAddress && pin[1] === "ssh-ed25519" && pin[2]);
  guard(
    Buffer.from(digest(Buffer.from(pin[2], "base64")), "hex")
      .toString("base64")
      .replace(/=+$/u, "") === "hTXBTcWN3iuJKsL4+0ymZOkDSOh8UYYeqvzYwmglS9M"
  );
  return [
    "-T",
    "-F",
    "none",
    "-b",
    approved.source,
    "-p",
    String(approved.port),
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "UserKnownHostsFile=" + hosts.replaceAll("\\", "/"),
    "-o",
    "GlobalKnownHostsFile=none",
    "-o",
    "HostKeyAlgorithms=ssh-ed25519",
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "IdentityAgent=none",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ConnectTimeout=10",
    "-i",
    identity,
    approved.account + "@" + writerAddress
  ];
}

export function fixedWriterLink(scope: EntryScope, identity: string, archive: string): WriterLink {
  guard(process.platform === "win32");
  const approved = entryScope.parse(scope);
  const hosts = join(homedir(), ".ssh", "nm348_linux164_known_hosts");
  directory(dirname(archive));
  const original = lstatSync(archive);
  guard(sameFile(original, original) && original.size > 0 && original.size <= workbenchLimit);
  function payload() {
    directory(dirname(archive));
    guard(sameFile(original, lstatSync(archive)));
    const fd = openSync(archive, "r");
    try {
      guard(sameFile(original, fstatSync(fd)));
      return createReadStream(archive, { fd, autoClose: true });
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }
  return {
    bytes: original.size,
    async exchange(frame, signal, answer) {
      const args = writerConnection(approved, identity, hosts);
      signal.throwIfAborted();
      const child = spawn("C:\\Windows\\System32\\OpenSSH\\ssh.exe", args, {
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"]
      });
      const cancel = new AbortController();
      const stop = () => {
        cancel.abort();
      };
      const active = AbortSignal.any([signal, cancel.signal]);
      const ended = new Promise<boolean>((resolve) => {
        child.once("error", stop);
        child.stdin.on("error", stop);
        child.stdout.on("error", stop);
        child.once("close", (code, reason) => {
          resolve(code === 0 && reason === null);
        });
      });
      try {
        const result = await whileActive(
          active,
          exchangeWriterBytes({ input: child.stdout, output: child.stdin, payload }, frame, active, answer)
        );
        guard(await whileActive(active, ended));
        active.throwIfAborted();
        return result;
      } finally {
        child.stdin.destroy();
        child.stdout.destroy();
        if (child.exitCode === null && child.signalCode === null) child.kill();
      }
    }
  };
}
