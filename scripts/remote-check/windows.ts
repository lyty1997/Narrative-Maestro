/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在 Windows x64 的临时目录取得按摘要锁定的公开依赖，免安装运行隔离 Linux 写作机。
 */

import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { download, runtimeFor, unpack } from "../native-check/downloads.ts";
import { clean, system, win } from "../native-check/process.ts";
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
  await download(
    cwd,
    "qemu.exe",
    "https://qemu.weilnetz.de/w64/2026/qemu-w64-setup-20261218.exe",
    "ce9e978ccf715a9cb987c7097ce7e99eb60567af771672eb215895943e89e3e0fa86dafa21394cd4dcfcb9b3f796515c43daa3dd1bef8983917bcc0466a6d2c8"
  );
  execFileSync("C:\\Program Files\\7-Zip\\7z.exe", ["x", "-oqemu", "-y", "qemu.exe"], {
    cwd,
    env,
    timeout: 120000,
    stdio: "ignore"
  });
  const seed = join(cwd, "seed");
  mkdirSync(seed);
  await download(
    seed,
    "atomic.deb",
    "https://archive.ubuntu.com/ubuntu/pool/main/g/gcc-14/libatomic1_14-20240412-0ubuntu1_amd64.deb",
    "f496d80626e1512456273965d44f47b281edf53fa26d0d8bd0defc5be7e4601c"
  );
  copyFileSync(await runtimeFor(cwd, false), join(seed, "node"));
  await download(
    cwd,
    "crane.tar.gz",
    "https://github.com/google/go-containerregistry/releases/download/v0.22.1/go-containerregistry_Windows_x86_64.tar.gz",
    "0e073ea8192c3b8442ec8aaf44d53c1050a09084669fae3a6ceb0f2026cf8b21"
  );
  unpack(cwd, "crane.tar.gz", "crane.exe");
  const empty = join(cwd, "oci");
  mkdirSync(empty);
  for (const [name, reference] of images) {
    console.log("导出固定的只读服务盘", name);
    const result = spawnSync(
      join(cwd, "crane.exe"),
      ["export", "--platform", "linux/amd64", reference, name],
      {
        cwd,
        env: { ...env, DOCKER_CONFIG: empty },
        windowsHide: true,
        encoding: "utf8",
        timeout: 300000
      }
    );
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

export async function windowsCheck(cwd: string, distribution: string): Promise<void> {
  check(win && process.arch === "x64" && statSync(sshProgram()).isFile(), "需要原生 Windows x64 OpenSSH");
  mkdirSync(cwd);
  const env = { ...clean(cwd), PATH: system };
  await dependencies(cwd, env);
  const qemu = join(cwd, "qemu");
  await remote(
    {
      cwd,
      env,
      exe: join(qemu, "qemu-system-x86_64.exe"),
      firmware: ["-L", join(qemu, "share"), "-bios", join(qemu, "share", "bios-256k.bin")]
    },
    distribution
  );
}
