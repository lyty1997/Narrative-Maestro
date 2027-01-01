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
  wireReply,
  wireRequest,
  workbenchLimit
} from "./managed-service-wire-format.ts";
import { wireReader, writeWire } from "./managed-service-wire-io.ts";
import { whileActive } from "./managed-service-pipe-io.ts";

interface Channel {
  input: Readable;
  output: Writable;
  payload(): Readable;
}

// 非交互请求须先结束写入。选版和启动要等对端返回最后一帧，才可以关闭本端的写方向。
export async function exchangeWriterBytes(channel: Channel, ...args: Parameters<WriterLink["exchange"]>) {
  const [frame, signal, answer] = args;
  const { input, output } = channel;
  const parsed = frame.subarray(0, header.length).equals(header) ? decodeWire(frame, wireRequest) : null;
  if (!parsed) entryInput(frame);
  const interactive = parsed?.op === "start" || parsed?.op === "stage";
  guard(interactive === (typeof answer === "function"));
  const source = wireReader(input);
  async function close() {
    const closed = finished(output, { readable: false, cleanup: true, signal });
    output.end();
    await closed;
    guard(output.writableFinished);
  }
  await writeWire(output, frame, signal);
  if (parsed?.op === "supply") {
    const payload = channel.payload();
    try {
      // 两端同时核实声明长度。最后一块要等原件读至正常 EOF 才能发走。
      for await (const data of wireReader(payload).body(parsed.bytes, signal)) {
        await writeWire(output, data, signal);
      }
    } finally {
      payload.destroy();
    }
  }
  if (!interactive) await close();
  if (!parsed) {
    const result = await source.line(signal, true);
    await source.end(signal);
    entryOutput(result);
    return result;
  }
  for (;;) {
    const line = await source.line(signal);
    const response = wireReply(parsed.op, line);
    if (!("nonce" in response)) {
      if (interactive) await close();
      await source.end(signal);
      return line;
    }
    guard(answer);
    source.clear();
    const value = answer(line);
    decodeWire(value, controllerAnswer);
    source.clear();
    await writeWire(output, value, signal);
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
