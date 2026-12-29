/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在临时 Linux 来宾内运行真实服务和隔离作者。提交已落库后切断第二次应答，回网页查原号。
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
  CLI_CONFIG,
  CliGrantSchema,
  CliPreviewSchema,
  CliContributionReceiptSchema,
  SshRegistrySchema
} from "@narrative-maestro/shared";
import { openCliTransport, type CliTransport } from "../../apps/api/src/cli/transport.ts";
import { DomainError } from "../../packages/core/src/errors.ts";
import {
  openCliFixture,
  revokeSingle,
  type CliAuthor,
  type CliFixture
} from "../../tests/db-integration/cli-fixture.ts";
import { grantKey, originHeaders, previewPath } from "../../tests/db-integration/cli-session-fixture.ts";
import {
  check,
  lostOperation,
  retainedOperation,
  secondQuestion,
  deviceName,
  original,
  question,
  suggestion,
  unknown
} from "./scenario.ts";
import { initialize } from "./database.ts";

// 实际断开来宾网卡，确认 sshd 自己回收了仍在等答复的登录进程，再关闭套接字服务。
function gateRunning(): boolean {
  const result = spawnSync("/usr/bin/pgrep", ["-u", "nm-writer"], {
    cwd: "/",
    stdio: "ignore",
    env: { NODE_ENV: "test" },
    timeout: 3000
  });
  if (result.status !== 0 && result.status !== 1) console.log("NM-FAILED process");
  check(result.status === 0 || result.status === 1, "核验登录进程");
  return result.status === 0;
}
function checkLogin(): void {
  const result = spawnSync("/usr/bin/ps", ["-u", "nm-writer", "-o", "stat=,comm="], {
    cwd: "/",
    encoding: "utf8",
    env: { NODE_ENV: "test" },
    timeout: 3000
  });
  check(result.status === 0, "核对断网前专用进程");
  const rows = result.stdout.trim().split("\n");
  check(
    rows.some((line) => line.includes("sshd")) &&
      rows.some((line) => /maestro|node/u.test(line)) &&
      !rows.some((line) => /postgres|valkey|^Z/u.test(line.trim())),
    "专用登录与数据库进程须分离"
  );
  console.log("NM-ACCOUNT");
}
async function loseNetwork(): Promise<void> {
  const network = Object.entries(networkInterfaces()).find(([, addresses]) =>
    addresses?.some((iface) => iface.address === "10.0.2.15")
  );
  check(network && /^[a-zA-Z0-9_-]+$/u.test(network[0]), "来宾专用网卡");
  const carrier = "/sys/class/net/" + network[0] + "/carrier";
  const linked = (): boolean => readFileSync(carrier, "utf8").trim() === "1";
  if (!linked()) console.log("NM-FAILED carrier");
  check(linked(), "虚拟网卡上线");
  checkLogin();
  const start = Date.now();
  console.log("NM-COMMITTED");
  while (linked() && Date.now() - start < 12000) await delay(100);
  check(!linked(), "断开网卡");
  console.log("NM-LINK-DOWN");
  while (gateRunning() && Date.now() - start < 55000) await delay(250);
  check(!gateRunning(), "回收登录进程");
  console.log("NM-REAPED", Date.now() - start);
}

async function confirm(f: CliFixture, a: CliAuthor, pair_code: string, session: string, prompt = question) {
  const preview = await f.web(a, previewPath, { pair_code }, undefined, originHeaders);
  const p = z.object({ data: CliPreviewSchema }).parse(preview.body).data;
  check(
    p.session_id === session &&
      "assistant" in p &&
      p.assistant === "antigravity" &&
      p.device_name === deviceName,
    "预览"
  );
  const issued = await f.web(
    a,
    a.grants,
    {
      session_id: session,
      pair_code,
      expected_grant_id: null,
      question: prompt,
      allow: ["discussion"],
      materials: [{ kind: "draft", id: a.chapter, revision: 2 }]
    },
    grantKey()
  );
  check(issued.status === 201, "签发");
  return z.object({ data: CliGrantSchema }).parse(issued.body).data;
}

async function readBack(
  f: CliFixture,
  a: CliAuthor,
  id: string,
  expected: string,
  prompt = question
): Promise<void> {
  const path = "/api/v1/projects/" + a.project + "/cli-contributions";
  const page = await f.web(a, path + "?operation_id=" + id);
  const [record] = z.object({ data: z.array(CliContributionReceiptSchema).length(1) }).parse(page.body).data;
  check(record?.executor === "antigravity" && record.operation_id === id, "回执");
  const response = await f.web(a, path + "/" + record.contribution_id);
  const detail = z
    .object({ data: z.object({ text: z.string(), question: z.string() }) })
    .parse(response.body).data;
  check(detail.text === expected && detail.question === prompt && response.cache === "no-store", "原件");
}

async function exercise(): Promise<void> {
  const [d] = SshRegistrySchema.parse(JSON.parse(readFileSync(CLI_CONFIG, "utf8"))).devices;
  check(d, "登记");
  const f = await openCliFixture();
  let bridge: CliTransport | undefined;
  let disconnect: Promise<boolean> | undefined;
  try {
    const a = await f.author();
    const b = await f.author();
    check(a.project !== b.project, "两台电脑独立样书");
    let retained: Awaited<ReturnType<typeof confirm>> | undefined;
    let removedId: string | undefined;
    await f.admin`INSERT INTO cli_devices(id,display_name,ssh_key_fingerprint) VALUES(${d.deviceId},${deviceName},${d.fingerprint})`;
    const operations: string[] = [];
    let grant: Awaited<ReturnType<typeof confirm>> | undefined;
    let ended = 0;
    let lookups = 0;
    let retainedWritten = false;
    let removalRequested = false;
    const service = f.cliService;
    // 仅验收用作者。看到服务确认的待配对状态后，从本机预览并通过已登录的网页接口授权。
    bridge = await openCliTransport({
      ...service,
      pairing: {
        ...service.pairing,
        async activateDevice(device) {
          const result = await service.pairing.activateDevice(device);
          const [state] = await f.admin`SELECT
         (SELECT count(*)::int FROM cli_devices WHERE disabled_at IS NULL) AS devices,
         (SELECT count(*)::int FROM cli_pair_sessions) AS delegations,
         (SELECT count(*)::int FROM cli_grants) AS books,
         (SELECT count(*)::int FROM cli_catalog_grants) AS catalogs,
         (SELECT count(*)::int FROM llm_usage_events) AS usage`;
          check(
            result &&
              state?.["devices"] === 2 &&
              state["delegations"] === 0 &&
              state["books"] === 0 &&
              state["catalogs"] === 0 &&
              state["usage"] === 0,
            "测试连接不能创建授权或调用模型"
          );
          console.log("NM-ENROLLED");
          return result;
        }
      },
      async sessionStatus(source) {
        const value = await service.sessionStatus(source);
        if ("pendingUntil" in value) {
          if (grant) {
            check(
              source.channel &&
                source.channel.deviceId !== d.deviceId &&
                !retained &&
                operations.length === 1,
              "同时连接第二本书"
            );
            retained = await confirm(f, b, source.pairCode, source.sessionId, secondQuestion);
            removedId = source.channel.deviceId;
            console.log("NM-REMOVEKEY");
          } else grant = await confirm(f, a, source.pairCode, source.sessionId);
        }
        return value;
      },
      async endSession(source, id) {
        check(grant && !ended, "独立退出");
        const result = await service.endSession(source, id);
        const [state] =
          await f.admin`SELECT p.ended_at IS NOT NULL AS ended,g.revoked_at IS NOT NULL AS revoked,g.expires_at
        FROM cli_grants g JOIN cli_pair_sessions p ON p.id=g.pair_session_id
        WHERE g.id=${grant.grant_id} AND p.id=${source.sessionId} AND p.mode='independent'`;
        check(state?.["ended"] && state["revoked"], "退出结果");
        check(
          z.coerce.date().parse(state["expires_at"]).getTime() === Date.parse(grant.expires_at),
          "跨进程读取和退出不得改变原授权截止"
        );
        grant = undefined;
        ended++;
        console.log("NM-ENDED");
        return result;
      },
      async context(source, signal) {
        const result = await service.context(source, signal);
        // 已写入与前台已交付是两个不同事件。幸存连接只在另一台收到回执后才发出此读。
        if (
          retainedWritten &&
          !removalRequested &&
          typeof source !== "string" &&
          source.channel?.deviceId === d.deviceId
        ) {
          check(result.question === question, "幸存连接的原授权");
          removalRequested = true;
          console.log("NM-STILLIVE");
        }
        return result;
      },
      async receipt(source, id) {
        const result = await service.receipt(source, id);
        check(grant && operations.length === 1 && operations[0] === id, "原号");
        await readBack(f, a, id, suggestion);
        const [row] = await f.admin`SELECT expires_at FROM cli_grants WHERE id=${grant.grant_id}`;
        check(
          z.coerce.date().parse(row?.["expires_at"]).getTime() === Date.parse(grant.expires_at),
          "调用不续期"
        );
        // 第一次让真实回执完整送达。第二次服务端已读到原件，在交付复核前撤权。
        lookups++;
        if (lookups === 1) return result;
        check(lookups === 2, "同号查回次数");
        await revokeSingle(f, a, grant.grant_id);
        const denied = await service.context(source).then(
          () => false,
          (error: unknown) => error instanceof DomainError && error.code === "cli.grant_invalid"
        );
        check(denied, "撤权后原身份不可取材");
        grant = undefined;
        console.log("NM-REVOKED");
        return result;
      },
      async submit(...args) {
        const result = await service.submit(...args);
        if (args[1] === retainedOperation) {
          check(
            retained && grant && typeof args[0] !== "string" && args[0].channel?.deviceId === removedId,
            "仅删公钥的旧连接"
          );
          await readBack(f, b, retainedOperation, suggestion, secondQuestion);
          check(!retainedWritten, "仅删公钥后只交一次");
          retainedWritten = true;
          return result;
        }
        operations.push(args[1]);
        if (operations.length === 2) {
          check(bridge, "受限连接");
          disconnect = loseNetwork().then(
            () => true,
            () => {
              console.log("NM-FAILED disconnect");
              return false;
            }
          );
          check(await disconnect, "断网回收失败");
        }
        return result;
      }
    });
    check(bridge, "未开启受限连接");
    console.log("NM-READY");
    // 从服务启动开始还要执行写作机核对、登记和双设备清理。在纯软件模拟中这些步骤可能超过八分钟。
    // 留足来宾内的准备时间。正式客户端的空闲时限、断网退出以及进程回收仍有各自的断言。
    const end = Date.now() + 900000;
    while (!disconnect && Date.now() < end) await delay(200);
    check(disconnect, "未收到待断线交稿");
    check(await disconnect, "未能核验断网回收");
    await bridge.close();
    check(
      operations.length === 2 && operations[1] === lostOperation && operations[0] !== lostOperation,
      "重复或换号交稿"
    );
    await readBack(f, a, lostOperation, unknown);
    check(lookups === 2 && removalRequested, "原号查回、撤权和移除确认");
    check(retained && removedId && grant, "双机分别授权");
    await readBack(f, b, retainedOperation, suggestion, secondQuestion);
    const [removed] =
      await f.admin`SELECT d.disabled_at IS NOT NULL AS disabled, d.hello_public_key IS NULL AS cleared,
      p.ended_at IS NOT NULL AS ended,g.revoked_at IS NOT NULL AS revoked
      FROM cli_devices d JOIN cli_pair_sessions p ON d.id=p.device_id JOIN cli_grants g ON g.pair_session_id=p.id
      WHERE d.id=${removedId} AND g.id=${retained.grant_id}`;
    check(
      removed?.["disabled"] && removed["cleared"] && removed["ended"] && removed["revoked"],
      "禁用、结束与保留交稿"
    );
    console.log("NM-PRESERVED");
    const [row] = await f.admin`SELECT draft_content_temp AS text,
      (SELECT count(*)::int FROM cli_contributions) AS count,
      (SELECT count(*)::int FROM llm_usage_events) AS usage,
      (SELECT count(*)::int FROM quota_monthly_buckets) AS buckets,
      (SELECT count(*)::int FROM cli_pair_sessions) AS sessions
      FROM chapters WHERE id=${a.chapter}`;
    check(
      row?.["count"] === 3 &&
        row["sessions"] === 3 + ended &&
        row["text"] === original &&
        row["usage"] === 0 &&
        row["buckets"] === 0,
      "最终状态"
    );
    check(grant, "断线后保留授权");
    await revokeSingle(f, a, grant.grant_id);
    console.log("NM-RECEIVED-ONCE");
  } finally {
    try {
      await bridge?.close();
    } finally {
      await f.close();
    }
  }
}

try {
  if (process.platform !== "linux" || process.env["NM_GUEST"] !== "isolated-521")
    throw new Error("测试来宾未就绪");
  if (process.argv[2] === "init") await initialize();
  else await exercise();
} catch {
  console.error("NM-FIXTURE-FAILED");
  process.exitCode = 1;
}
