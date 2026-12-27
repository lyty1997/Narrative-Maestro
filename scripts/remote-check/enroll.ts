/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：核对发布包的新连接引导，独立回放旧文件向导，使用已安装的客户端检查目标。
 */

import { join } from "node:path";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { deviceRequest, deviceAnswer, type Transfer } from "../../packages/core/src/services/cli-device.ts";
import { type DeviceRequest, type SshTarget } from "@narrative-maestro/shared";
import { readRegistration } from "../native/files.ts";
import { receipt, setup } from "../native/package.ts";
import { reservePort } from "./machine.ts";
import { runChild } from "../native-check/process.ts";
import type { Seat } from "./client.ts";
import { check, deviceName, writerName } from "./scenario.ts";

const legacy = join(import.meta.dirname, "legacy-wizard.ts");

export async function application(seat: Seat, dist: string, temp: string) {
  const folder = join(temp, "申请 文件");
  mkdirSync(folder);
  const guide = await runChild({
    cwd: seat.cwd,
    exe: join(dist, setup),
    input: ["4", seat.root, ""].join("\r\n")
  });
  check(guide.includes("narrative-maestro auth") && !guide.includes("CREATE"), "新版安装器引导设备配对");
  const ask = await runChild({
    cwd: seat.cwd,
    exe: process.execPath,
    args: [legacy],
    input: ["1", deviceName, "CREATE", folder, ""].join("\r\n")
  });
  const files = readdirSync(folder);
  check(files.length === 1 && files[0], "只传公开申请");
  const request = deviceRequest(readFileSync(join(folder, files[0])));
  check(
    ask.includes(request.sha256) &&
      !ask.includes(request.data.ssh_public_key) &&
      request.data.entries.length === 1 &&
      request.data.entries[0]?.entry_id === seat.row.entry.entry_id &&
      !request.raw.includes("PRIVATE"),
    "公开申请和本人核对"
  );
  check(readRegistration(seat.root)?.entry.target === null, "申请不会切换写作机");
  const again = await runChild({
    cwd: seat.cwd,
    exe: process.execPath,
    args: [legacy],
    input: ["3", request.data.request_id, "", "", ""].join("\n")
  });
  check(again.includes(request.raw) && again.includes(request.sha256), "本人复制与导出一致");
  writeFileSync(join(temp, "seed", "request.json"), request.raw, { flag: "wx" });
  console.log("仅传公开申请文件，复制与导出字节相同，当前写作机未改变");
  return request;
}

export async function acceptAnswer(
  seat: Seat,
  temp: string,
  request: Transfer<DeviceRequest>,
  prior: SshTarget
) {
  const folder = join(seat.root, "..", "切换 目录");
  mkdirSync(folder);
  const path = join(temp, "answer.json");
  const answer = deviceAnswer(readFileSync(path), request);
  const { host, port, host_key, device_id } = answer.data;
  check(
    host === "127.0.0.1" && port === prior.port && host_key === prior.host_key && device_id !== seat.deviceId,
    "来宾导出的地址或身份不符"
  );
  const original = readFileSync(join(seat.root, receipt));
  const apply = (file: string, code: string, decision: string, status = 0) =>
    runChild({
      cwd: folder,
      exe: process.execPath,
      args: [legacy],
      status,
      input: ["2", file, code.slice(0, 12), decision, ""].join("\r\n")
    });
  const preserved = () => {
    check(original.equals(readFileSync(join(seat.root, receipt))), "未完成核对不得改变原登记");
  };
  await apply(path, "bad", "TEST", 1);
  preserved();
  await apply(path, answer.sha256, "NO");
  preserved();
  const bad = join(folder, "无效答复.json");
  for (const change of [{ v: 1 }, { command: "rejected" }, { request_id: seat.deviceId }]) {
    writeFileSync(bad, JSON.stringify({ ...answer.data, ...change }));
    await apply(bad, answer.sha256, "TEST", 1);
    preserved();
  }
  const wrong = deviceAnswer(JSON.stringify({ ...answer.data, host_key: seat.key }), request);
  writeFileSync(bad, wrong.raw);
  await apply(bad, wrong.sha256, "TEST", 1);
  preserved();
  const offline = deviceAnswer(JSON.stringify({ ...answer.data, port: await reservePort() }), request);
  check(offline.data.port !== port, "隔离端口与来宾分离");
  writeFileSync(bad, offline.raw);
  await apply(bad, offline.sha256, "TEST", 1);
  preserved();
  console.log("错校验码、取消、版本不符、附加参数、串申请、错主机、服务不可达均保留原目标");
  for (let n = 0; n < 2; n++) {
    const output = await apply(path, answer.sha256, "TEST");
    check(
      output.includes(answer.sha256) &&
        output.includes(writerName + "连接测试通过，尚未分享作品") &&
        !output.includes("PRIVATE"),
      "本人核对并测试"
    );
  }
  const row = readRegistration(seat.root);
  const credentials = join(seat.root, "devices", device_id);
  check(
    row?.entry.target?.kind === "ssh" &&
      row.entry.target.device_id === device_id &&
      row.entry.target.host_key === host_key,
    "新设备保存"
  );
  const listed = await runChild({
    cwd: folder,
    exe: row.path,
    args: ["remote", "list", "--jsonl"],
    input: '{"op":"remote.list"}\n'
  });
  check(
    listed.trimEnd() ===
      JSON.stringify({ items: [{ name: writerName, assistant: row.entry.assistant, current: true }] }),
    "离线仅列已核对的写作机"
  );
  const diagnosis = await runChild({ cwd: folder, exe: row.path, args: ["doctor"] });
  check(
    diagnosis.includes(writerName) &&
      diagnosis.includes("未核实") &&
      !diagnosis.includes(request.data.ssh_public_key),
    "重开并换目录后保留目标"
  );
  console.log("无共享剪贴板，原生客户端核对、激活、同一申请重试及新目录重启通过");
  return { ...seat, cwd: folder, row, credentials, deviceId: device_id, key: request.data.ssh_public_key };
}
