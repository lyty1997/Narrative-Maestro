/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：同一套真实进程、虚构样书和隔离 Linux 写作机检查供原生验收使用。
 */

import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareSeat, verifyHost, refusedChannels, session } from "./client.ts";
import { check } from "./scenario.ts";
import { separate } from "./separate.ts";
import { application, acceptAnswer } from "./enroll.ts";
import { bundleSea, seaConfig } from "../native/sea.ts";
import { withGuest, reservePort, type Lab } from "./machine.ts";
import { seed } from "./seed.ts";

export async function remote(lab: Lab, distribution: string, writer?: string): Promise<void> {
  const seat = await prepareSeat(lab.cwd, distribution);
  await seed(join(lab.cwd, "seed"), seat.deviceId, seat.row.entry.entry_id, seat.key);
  const second = join(lab.cwd, "第二台");
  mkdirSync(second);
  const applicant = await prepareSeat(second, distribution);
  check(
    applicant.key !== seat.key && applicant.row.entry.entry_id !== seat.row.entry.entry_id,
    "两套独立安装"
  );
  const request = await application(applicant, distribution, lab.cwd);
  const port = await reservePort();
  const dir = join(lab.cwd, "seed");
  writeFileSync(join(dir, "port"), String(port), { flag: "wx" });
  if (writer) {
    check(process.platform === "linux", "只在受控 Linux 试验机验证准备程序");
    const directory = join(lab.cwd, "seed", "admin");
    mkdirSync(directory);
    for (const file of ["maestro-gate", "maestro-writer", "writer.conf", "NOTICE.txt", "SHA256SUMS"])
      copyFileSync(join(writer, file), join(directory, file));
  } else {
    // Windows 不能在宿主上生成 Linux 可执行文件。仅传构建输入，受限入口和向导在 Linux 来宾封装。
    await bundleSea(dir, "writer", { __MAESTRO_GATE__: JSON.stringify("__NM_TEST_GATE_DIGEST__") });
    writeFileSync(join(dir, "writer.json"), seaConfig("/opt/writer.mjs", "/opt/maestro-writer"), {
      flag: "wx"
    });
  }
  await withGuest({ ...lab, prepared: true, port }, async (port, key, wait) => {
    const target = await verifyHost(seat, key, port);
    console.log("错指纹拒绝与离线诊断通过");
    refusedChannels(seat, target);
    console.log("专用账号拒绝转发、附加命令与文件子系统");
    const prior = await verifyHost(applicant, key, port);
    const enrolled = await acceptAnswer(applicant, distribution, lab.cwd, request, prior);
    check(enrolled.key !== seat.key && enrolled.deviceId !== seat.deviceId, "两份独立连接身份");
    await separate(enrolled, () => wait("REMINDER"));
    await session(enrolled, { mode: "revoke" });
    console.log("配对、授权取材、交回、查回与撤权通过");
    await session(seat, {
      mode: "disconnect",
      during: async () => {
        await session(enrolled, { mode: "remove", wait });
        console.log("仅删公钥后原连接仍能交稿，正式移除后空闲前台已退出，重新连接失败");
      }
    });
  });
  console.log("已验证虚拟网卡断开、两端回收、无重复交稿与网页查回");
}
