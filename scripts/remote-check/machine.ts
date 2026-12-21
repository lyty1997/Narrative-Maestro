/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把测试流量限制在回环到临时 Linux 来宾的专用 SSH，写入落库后断开虚拟网卡并核验回收。
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { CLI_SHUTDOWN_MS, SshPublicKeySchema } from "@narrative-maestro/shared";
import { testVaultAvailable } from "../native-check/keyring.ts";
import { check } from "./scenario.ts";

export interface Lab {
  exe: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  firmware: string[];
  prepared?: boolean;
  port?: number;
}
export async function reservePort(): Promise<number> {
  const server = createServer();
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await ready;
  const address = server.address();
  const closed = once(server, "close");
  server.close();
  await closed;
  check(address && typeof address !== "string", "预留专用端口");
  return address.port;
}
export async function withGuest(
  lab: Lab,
  run: (
    port: number,
    hostKey: string,
    wait: (event: "KEYGONE" | "REMOVED" | "REMINDER") => Promise<void>
  ) => Promise<void>
): Promise<void> {
  const port = lab.port ?? (await reservePort());
  const serial = join(lab.cwd, "console.log");
  const vm = spawn(
    lab.exe,
    [
      ...lab.firmware,
      "-accel",
      "tcg",
      "-cpu",
      "max",
      "-smp",
      "2",
      "-m",
      "3072",
      "-display",
      "none",
      "-vga",
      "none",
      "-monitor",
      "none",
      "-no-reboot",
      "-qmp",
      "stdio",
      "-rtc",
      "base=utc,clock=host",
      "-smbios",
      "type=1,serial=nm-test-521",
      "-serial",
      "file:console.log",
      "-serial",
      "file:answer.json",
      "-device",
      "virtio-net-pci,id=writer,netdev=private,romfile=",
      "-netdev",
      "user,id=private,restrict=on,ipv6=off,hostfwd=tcp:127.0.0.1:" +
        String(port) +
        "-:" +
        String(lab.port ?? (lab.prepared ? 22 : 2233)),
      "-drive",
      "file=ubuntu.img,format=qcow2,if=virtio,snapshot=on",
      "-drive",
      "if=virtio,format=raw,file.driver=vvfat,file.dir=seed,file.label=CIDATA,readonly=on",
      "-drive",
      "file=age.tar,if=virtio,format=raw,readonly=on",
      "-drive",
      "file=valkey.tar,if=virtio,format=raw,readonly=on"
    ],
    { cwd: lab.cwd, env: lab.env, shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
  );
  const state = { closed: false, failed: false, linked: true };
  vm.on("error", () => {
    state.failed = true;
  });
  vm.stdin.on("error", () => {
    state.failed = true;
  });
  vm.stdout.on("error", () => {
    state.failed = true;
  });
  vm.stderr.on("error", () => {
    state.failed = true;
  });
  vm.stderr.resume();
  const exit = new Promise<number | null>((resolve) =>
    vm.once("close", (code) => {
      state.closed = true;
      resolve(code);
    })
  );
  const execute = (command: string, args: Record<string, unknown> = {}): void => {
    vm.stdin.write(JSON.stringify({ execute: command, arguments: args }) + "\n");
  };
  let qmp = "";
  vm.stdout.on("data", (b: Buffer) => {
    qmp += b.toString();
    if (qmp.includes('"error"') || qmp.length > 65536) state.failed = true;
  });
  const read = (): string => {
    if (!existsSync(serial)) return "";
    check(statSync(serial).size < 1024 * 1024, "串口输出超限");
    return readFileSync(serial, "utf8");
  };
  const marked = (s: string, label: string): boolean => s.includes("NM-" + label);
  const start = Date.now();
  let last = "";
  function progress(): string {
    const output = read();
    const stage =
      output
        .match(
          /^NM-(?:CHECK [a-z]+|PREPARED|VERIFIED|ENROLLED|RUNTIME|GATE|MIGRATED \d+|ISOLATED|READY|REMINDER|ENDED|REVOKED|REMOVEKEY|KEYGONE|STILLIVE|DISABLED|REMOVED|PRESERVED|ACCOUNT|COMMITTED|LINK-DOWN|REAPED \d+|RECEIVED-ONCE|LOGS|FINISHED)/gmu
        )
        ?.at(-1) ?? "启动";
    if (last !== stage) {
      last = stage;
      console.log("Linux", stage, "耗时秒", Math.round((Date.now() - start) / 1000));
    }
    const failed = /^NM-FAILED(?: ([a-z]+))?/mu.exec(output);
    check(!failed && !state.failed, "来宾阶段失败 " + (failed?.[1] ?? last));
    return output;
  }
  try {
    execute("qmp_capabilities");
    while (!marked(progress(), "READY")) {
      check(!state.closed && Date.now() - start < 1_200_000, "来宾未就绪 " + last);
      await delay(500);
    }
    const hostKey = SshPublicKeySchema.parse(/NM-HOST (ssh-ed25519 [A-Za-z0-9+/]{68})/u.exec(read())?.[1]);
    const client = run(port, hostKey, async (event) => {
      const end = Date.now() + (event === "REMINDER" ? 65000 : 240000);
      while (!marked(progress(), event)) {
        check(!state.closed && Date.now() < end, "未等到写作机确认 " + event);
        await delay(200);
      }
    });
    const finish = { done: false };
    const outcome = client.then(
      () => {
        finish.done = true;
        return null;
      },
      (cause: unknown) => {
        finish.done = true;
        return cause instanceof Error ? cause : new Error("客户端验收未完成");
      }
    );
    try {
      while (!finish.done || !state.closed) {
        const output = progress();
        if (state.linked && marked(output, "COMMITTED")) {
          state.linked = false;
          execute("set_link", { name: "writer", up: false });
        }
        if (finish.done) {
          const problem = await outcome;
          if (problem) throw problem;
        }
        check(Date.now() - start < 1_800_000, "来宾运行超时 " + last);
        await delay(200);
      }
      check(!(await outcome), "原生执行中断");
    } finally {
      if (!finish.done) execute("quit");
      await outcome;
    }
    const output = progress();
    const required = [
      ...(lab.prepared
        ? [
            "PREPARED",
            "VERIFIED",
            "ENROLLED",
            "KEYGONE",
            "STILLIVE",
            "DISABLED",
            "REMOVED",
            "PRESERVED",
            "CHECK stopped"
          ]
        : []),
      ...(lab.prepared && testVaultAvailable() ? ["ENDED"] : []),
      ...(lab.prepared && testVaultAvailable() && process.platform === "win32" ? ["REMINDER"] : []),
      "RUNTIME",
      "GATE",
      "MIGRATED",
      "ISOLATED",
      "REVOKED",
      "ACCOUNT",
      "COMMITTED",
      "LINK-DOWN",
      "REAPED",
      "RECEIVED-ONCE",
      "LOGS",
      "FINISHED"
    ];
    check(
      !state.linked && (await exit) === 0 && required.every((marker) => marked(output, marker)),
      "来宾证据不完整"
    );
  } finally {
    if (!state.closed) {
      execute("quit");
      const kill = setTimeout(() => {
        vm.kill("SIGKILL");
      }, CLI_SHUTDOWN_MS);
      try {
        await exit;
      } finally {
        clearTimeout(kill);
      }
    }
  }
}
