/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对本机模拟器和按摘要锁定的只读磁盘，运行隔离 Linux 写作机。
 */

import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { download, runtimeFor, unpack } from "../native-check/downloads.ts";
import { clean, system, win } from "../native-check/process.ts";
import { fileHash } from "../native/files.ts";
import { sshProgram } from "../native/ssh.ts";
import { remote } from "./run.ts";
import { check } from "./scenario.ts";

// 本仓库 deploy/docker-compose.dev.yml 中的公开镜像。仅导出只读文件，不在宿主运行服务。
const images = [
  [
    "age.tar",
    "apache/age:dev_snapshot_PG16@sha256:604aaf55baf4c566ac4bffa10b11dc3e3baeceed35f99d4402609c8924772ea4"
  ],
  [
    "valkey.tar",
    "valkey/valkey:9.1-alpine@sha256:de31910896150d5e754a07d57d227cfdde4e258ddd0d1aa4607f2d2f95843715"
  ]
] as const;

async function dependencies(cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  console.log("下载并核对公开的 Linux 基础镜像和测试工具");
  await download(
    cwd,
    "ubuntu.img",
    "https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261211/ubuntu-24.04-minimal-cloudimg-amd64.img",
    "998917f30f02a11770923b651ee0b8526b54096b375981b4b3d1fbf232e59b60"
  );
  const seed = join(cwd, "seed");
  mkdirSync(seed);
  await download(
    seed,
    "atomic.deb",
    "https://archive.ubuntu.com/ubuntu/pool/main/g/gcc-14/libatomic1_14-20240412-0ubuntu1_amd64.deb",
    "f496d80626e1512456273965d44f47b281edf53fa26d0d8bd0defc5be7e4601c"
  );
  copyFileSync(win ? await runtimeFor(cwd, false) : process.execPath, join(seed, "node"));
  const crane = win ? "crane.exe" : "crane";
  await download(
    cwd,
    "crane.tar.gz",
    "https://github.com/google/go-containerregistry/releases/download/v0.22.1/go-containerregistry_" +
      (win ? "Windows" : "Linux") +
      "_x86_64.tar.gz",
    win
      ? "0e073ea8192c3b8442ec8aaf44d53c1050a09084669fae3a6ceb0f2026cf8b21"
      : "0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0"
  );
  unpack(cwd, "crane.tar.gz", crane);
  const empty = join(cwd, "oci");
  mkdirSync(empty);
  for (const [name, reference] of images) {
    console.log("导出固定的只读服务盘", name);
    const result = spawnSync(join(cwd, crane), ["export", "--platform", "linux/amd64", reference, name], {
      cwd,
      env: { ...env, DOCKER_CONFIG: empty },
      windowsHide: true,
      encoding: "utf8",
      timeout: 300000
    });
    if (result.status !== 0) {
      const reason =
        /TOOMANYREQUESTS|MANIFEST_UNKNOWN|UNAUTHORIZED|timeout|unexpected EOF|TLS handshake|no such host/iu.exec(
          result.stderr
        )?.[0];
      throw new Error(name + " 导出失败 " + (reason ?? result.error?.name ?? String(result.status)));
    }
    check(statSync(join(cwd, name)).size > 0, "空服务盘");
  }
}

export async function platformCheck(cwd: string, distribution: string): Promise<void> {
  if (!win) {
    check(
      process.platform === "linux" && process.arch === "x64" && statSync(sshProgram()).isFile(),
      "需要原生 Linux x64 OpenSSH"
    );
    const exe = "/usr/bin/qemu-system-x86_64";
    const env = { ...clean(cwd), PATH: "/usr/bin:/bin" };
    mkdirSync(cwd);
    const version = execFileSync(exe, ["--version"], { cwd, env, encoding: "utf8", timeout: 30000 });
    check(version.startsWith("QEMU emulator version "), "需要系统版 QEMU");
    await dependencies(cwd, env);
    await remote({ cwd, env, exe, firmware: [] }, distribution, join(distribution, "..", "writer"));
    return;
  }
  check(process.arch === "x64" && statSync(sshProgram()).isFile(), "需要原生 Windows x64 OpenSSH");
  mkdirSync(cwd);
  const env = { ...clean(cwd), PATH: system };
  // https://www.qemu.org/download/#windows 的 UCRT64 发行包。此路径只在 CI 验收进程使用。
  const root = process.env["NM_TEST_MSYS2"];
  check(root && isAbsolute(root), "请用 NM_TEST_MSYS2 指定已核实的 MSYS2 绝对安装目录");
  const exe = join(root, "ucrt64", "bin", "qemu-system-x86_64.exe");
  const share = join(root, "ucrt64", "share", "qemu");
  const bios = join(share, "bios-256k.bin");
  const executableHash = fileHash(exe);
  const biosHash = fileHash(bios);
  const version = execFileSync(exe, ["--version"], { cwd, env, encoding: "utf8", timeout: 30000 });
  const release = /^QEMU emulator version (\d+\.\d+\.\d+)/u.exec(version)?.[1];
  check(release, "未识别 Windows 的 QEMU");
  console.log("隔离模拟器 QEMU", release, "程序和固件 SHA-256", executableHash, biosHash);
  await dependencies(cwd, env);
  await remote(
    {
      cwd,
      env,
      exe,
      firmware: ["-L", share, "-bios", bios]
    },
    distribution
  );
}
