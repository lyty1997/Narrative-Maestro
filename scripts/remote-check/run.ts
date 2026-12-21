/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：同一套真实进程、虚构样书和隔离 Linux 写作机检查供原生验收使用。
 */

import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { prepareSeat, verifyHost, refusedChannels, session } from "./client.ts";
import { check } from "./scenario.ts";
import { withGuest, type Lab } from "./machine.ts";
import { seed } from "./seed.ts";

export async function remote(lab: Lab, distribution: string, writer?: string): Promise<void> {
  const seat = await prepareSeat(lab.cwd, distribution);
  await seed(join(lab.cwd, "seed"), seat.deviceId, seat.row.entry.entry_id, seat.key);
  if (writer) {
    check(process.platform === "linux", "只在受控 Linux 试验机验证准备程序");
    const directory = join(lab.cwd, "seed", "admin");
    mkdirSync(directory);
    for (const file of ["maestro-gate", "maestro-writer", "writer.conf", "NOTICE.txt", "SHA256SUMS"])
      copyFileSync(join(writer, file), join(directory, file));
    copyFileSync(join(import.meta.dirname, "prepare.sh"), join(lab.cwd, "seed", "prepare.sh"));
  }
  await withGuest({ ...lab, prepared: !!writer }, async (port, key) => {
    const target = await verifyHost(seat, key, port);
    console.log("错指纹拒绝与离线诊断通过");
    refusedChannels(seat, target);
    console.log("专用账号拒绝转发、附加命令与文件子系统");
    await session(seat, false);
    console.log("配对、授权取材、交回、查回与撤权通过");
    await session(seat, true);
  });
  console.log("已验证虚拟网卡断开、两端回收、无重复交稿与网页查回");
}
