/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只测隔离控制面与失败关闭行为，不向真实桌面、业务或设备发请求。
 */
import { logPath, parseLog, readOnlyReport, resumeCleanup } from "../../scripts/cross-machine/report.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isBuiltin } from "node:module";
import { randomUUID } from "node:crypto";
import { build } from "esbuild";
import postgres from "postgres";
import {
  base,
  checkCapacity,
  checkMachine,
  desktopFailure,
  desktopRoot
} from "../../scripts/cross-machine/desktop.ts";
import { verifyOriginHost } from "../../scripts/cross-machine/origin.ts";
import { assertFreshRegistry } from "../../scripts/cross-machine/origin-exchange.ts";
import {
  parseHistory,
  referenceHash,
  references,
  restoreHistory,
  verifyRetention
} from "../../scripts/cross-machine/removal-history.ts";
import { receive } from "../../scripts/cross-machine/origin-control.ts";
import { Limits, start, verifyCompleted, requireStopped } from "../../scripts/cross-machine/batch-policy.ts";
import { Readable } from "node:stream";
import { beginDesktop, decode, identifiers, publicCert } from "../../scripts/cross-machine/live-link.ts";
import { registrarReady } from "../../scripts/cross-machine/origin-browser.ts";
import { newDataset } from "../../scripts/cross-machine/seed.ts";
import { checkOwnership, dataPlan, images, marker, services } from "../../scripts/cross-machine/data-plan.ts";
import { digest } from "../../scripts/native/package.ts";
import { it, expect, vi } from "vitest";
import {
  allocate,
  activationDelay,
  verifierTime,
  verifyClocks,
  Blocked,
  inventory,
  recover,
  resources,
  runMatrix,
  verifyLease,
  verifySlot,
  type Check,
  type Owner,
  type Event
} from "../../scripts/cross-machine/lab.ts";

import {
  requiredSteps,
  sample,
  verifyDataset,
  verifyBindings,
  unchanged,
  codes
} from "../../scripts/cross-machine/suite.ts";

const runId = "ab".repeat(12);
it("各端时区和墙钟独立，偏移与跳时不影响验收资格，缺失或损坏的样本仍失败", () => {
  const host = { sent: 10000, remote: 10000, received: 10100 };
  const t = Date.parse("2026-12-28T20:08:42+08:00");
  expect(t).toBe(Date.parse("2026-12-28T07:08:42-05:00"));
  for (const jump of [-31536000000, -172800000, -5400, 0, 310000, 172800000, 31536000000]) {
    verifyClocks({ ...host, remote: t }, { ...host, remote: t + jump });
    verifyClocks({ ...host, remote: t + jump }, { ...host, remote: t });
    const { lab, info } = fixture();
    verifySlot(lab, { ...info(), clock: t + jump });
  }
  for (const invalid of [
    { remote: 0.1 },
    { sent: -1 },
    { received: 9999 },
    { remote: NaN },
    { remote: Date.UTC(1950, 0, 1) },
    { remote: Date.UTC(10000, 0, 1) }
  ]) {
    expect(() => {
      verifyClocks(host, { ...host, ...invalid });
    }).toThrow();
  }
});
it("双向公开样本只接收可签发窗口内的完整 UTC 毫秒", () => {
  const earliest = Date.UTC(1950, 0, 1) + 60000,
    latest = Date.UTC(10000, 0, 1) - 3600001;
  for (const time of [earliest, -1001, -1, 0, 1, latest]) expect(verifierTime(String(time))).toBe(time);
  for (const raw of [
    "",
    "0 ",
    "+1",
    "01",
    "-0",
    "1.0",
    "0\n",
    "\u00b1",
    "1e3",
    String(earliest - 1),
    String(latest + 1)
  ])
    expect(() => verifierTime(raw)).toThrow();
});
it("桌面回收和各批次等待不依赖墙钟", () => {
  const read = (name: string) => readFileSync(join("scripts/cross-machine", name), "utf8");
  const desktop = read("batch-desktop.ps1");
  expect(desktop).not.toMatch(/Get-Date|\]::(?:Utc)?Now/iu);
  expect(desktop).toContain("Stopwatch]::StartNew()");
  expect(desktop).toContain("$elapsed.Elapsed.TotalSeconds -ge 95");
  for (const name of ["origin-live", "origin-exchange", "windows-live", "run-batch"]) {
    const text = read(name + ".ts");
    expect(text).toContain("performance.now()");
    expect(text).not.toMatch(/(?:=\s*|while\s*\(\s*|guard\s*\(\s*)Date\.now\(/u);
  }
});
it("证书协商结束后两桌面按原始标识独立生成同名样书，拒绝附带对方稿件", () => {
  const data = newDataset(runId);
  for (const key of ["a", "b"] as const) {
    const {
      tenant,
      account,
      book: { project, chapter }
    } = data[key];
    const other = data[key === "a" ? "b" : "a"];
    const body = { tenant, account, project, chapter, denied: [other.book.project, data.second.project] };
    const raw = JSON.stringify({ run: runId, actor: key, n: 2, phase: "begin", body });
    const result = beginDesktop(runId, key, decode(raw, runId, key, 2, "begin"));
    expect(result.author).toEqual(data[key]);
    expect(result.denied).toEqual(body.denied);
    expect(() => beginDesktop(runId, key, { ...body, draft: other.book.draft })).toThrow();
  }
});
it("交付前按 Windows 实际读钟等待生效，拒绝过期、无效或超限证书", () => {
  const start = Date.parse("2026-12-28T14:08:42Z");
  const end = start + 86400000;
  expect(activationDelay(start, end, start - 1412)).toBe(1412);
  expect(activationDelay(start, end, start - 5000)).toBe(5000);
  expect(activationDelay(start, end, start)).toBe(0);
  expect(activationDelay(start, end, end - 1)).toBe(0);
  for (const now of [NaN, end, start - 5001]) expect(() => activationDelay(start, end, now)).toThrow();
  expect(() => activationDelay(NaN, end, start)).toThrow();
  expect(() => activationDelay(start, start, start - 1)).toThrow();
});
it("断线和单侧确认都不能作为双桌面停止的证据", () => {
  const yes = { stopped: true },
    no = { stopped: false };
  for (const peers of [undefined, { a: yes, b: no }, { a: no, b: yes }, { a: no, b: no }]) {
    expect(() => {
      requireStopped(peers);
    }).toThrow();
  }
  requireStopped({ a: yes, b: yes });
});
it("本机批次按开始计轮，拒绝重放、倒退、超出 8 轮或满 8 小时的请求", () => {
  const batch = new Limits(100);
  expect(() => {
    batch.take(runId, 99);
  }).toThrow();
  batch.take(runId, 100);
  expect(() => {
    batch.take(runId, 101);
  }).toThrow();
  for (let i = 1; i <= 7; i++) batch.take(String(i).repeat(24), 101 + i);
  expect(batch.full()).toBe(true);
  expect(() => {
    batch.take("9".repeat(24), 109);
  }).toThrow();
  const deadline = new Limits(0);
  deadline.take(runId, 28800000 - 1);
  expect(() => {
    deadline.take("9".repeat(24), 28800000);
  }).toThrow();
});
it("两端证据绑定具体租户、作者、包和申请，额外设备或未停止时不得自动回收", () => {
  const data = newDataset(runId);
  const pack = { build: "windows", round: 1, sha256: digest("windows") };
  const a = { account: data.a.account, tenant: data.a.tenant };
  const b = { account: data.b.account, tenant: data.b.tenant };
  const job = start.parse({ run: runId, pack, a, b });
  const first = { id: "01a2b631-afe8-7fbc-a06a-000000000001", request: digest("a") };
  const next = { id: "01a2b631-afe8-7fbc-a06a-000000000002", request: digest("b") };
  const one = { actor: "a", ...a, proof: { ...first, pack } };
  const two = { actor: "b", ...b, proof: { ...next, pack } };
  const proof = { run: runId, stopped: true, bindings: [one, two] };
  verifyCompleted(job, proof, [next, first]);
  verifyCompleted(job, { ...proof, bindings: [one] }, [first]);
  expect(() => {
    verifyCompleted(job, proof, [first, next, next]);
  }).toThrow();
  expect(() => {
    verifyCompleted(job, proof, [first, { ...next, request: first.request }]);
  }).toThrow();
  for (const edit of [
    { stopped: false },
    { run: "cd".repeat(12) },
    { bindings: [two, one] },
    { bindings: [one, one] },
    { bindings: [one, { ...two, tenant: a.tenant }] },
    { bindings: [one, { ...two, account: a.account }] },
    { bindings: [one, { ...two, proof: { ...next, pack: { ...pack, round: 2 } } }] },
    { bindings: [one, { ...two, proof: { ...next, pack: { ...pack, sha256: digest("linux") } } }] }
  ])
    expect(() => {
      verifyCompleted(job, { ...proof, ...edit }, [first, next]);
    }).toThrow();
  expect(() => start.parse({ ...job, command: "unexpected" })).toThrow();
});
it("新空库只接受全空登记，不能把仍需核验的禁用历史当作已清理", () => {
  const old = { deviceId: randomUUID(), fingerprint: "SHA256:" + "A".repeat(43) };
  expect(() => {
    assertFreshRegistry({ devices: [] });
  }).not.toThrow();
  expect(() => {
    assertFreshRegistry({ devices: [], removed: [] });
  }).not.toThrow();
  expect(() => {
    assertFreshRegistry({ devices: [old] });
  }).toThrow();
  expect(() => {
    assertFreshRegistry({ devices: [], removed: [old] });
  }).toThrow();
  expect(() => {
    assertFreshRegistry({ devices: [], removed: null });
  }).toThrow();
  assertFreshRegistry({ devices: [], removed: [{ ...old, request: {} }] }, [old]);
  expect(() => {
    assertFreshRegistry({ devices: [], removed: [] }, [old]);
  }).toThrow();
  expect(() => {
    assertFreshRegistry({ devices: [], removed: [{ ...old, deviceId: randomUUID() }] }, [old]);
  }).toThrow();
  expect(() => {
    assertFreshRegistry({ devices: [old], removed: [old] }, [old]);
  }).toThrow();
});
it("跨轮归档核对实例、完整性和微秒时间，只允许新增本轮禁用行", () => {
  const machine = randomUUID();
  const old = {
    deviceId: randomUUID(),
    fingerprint: "SHA256:" + "A".repeat(43),
    created: "2026-12-27T10:00:00.123456Z",
    disabled: "2026-12-27T10:01:00.234567Z"
  };
  const next = { ...old, deviceId: randomUUID(), fingerprint: "SHA256:" + "B".repeat(42) + "A" };
  const body = { machine, run: runId, rows: [old] };
  const raw = JSON.stringify({ ...body, sha256: digest(JSON.stringify(body)) });
  const history = parseHistory(raw, machine);
  expect(() => parseHistory(raw, randomUUID())).toThrow();
  expect(() => parseHistory(raw.replace(".123456", ".123457"), machine)).toThrow();
  expect(() => parseHistory(raw.slice(0, -1), machine)).toThrow();
  expect(() => references.parse([old, { ...old, deviceId: randomUUID() }])).toThrow();
  expect(() => references.parse([old, { ...next, deviceId: old.deviceId }])).toThrow();
  const hash = referenceHash([next, old]);
  expect(verifyRetention(history, [old, next], hash)).toHaveLength(2);
  expect(() => verifyRetention(history, [old], hash)).toThrow();
  expect(() => verifyRetention(history, [{ ...old, created: old.disabled }, next], hash)).toThrow();
  expect(() => verifyRetention(history, [old, { ...next, disabled: null }], hash)).toThrow();
  expect(() => verifyRetention(history, [old, { ...next, account: randomUUID() }], hash)).toThrow();
});
it("历史恢复用文本绑定微秒时间，防止驱动按 timestamptz 重新序列化", async () => {
  const row = {
    deviceId: randomUUID(),
    fingerprint: "SHA256:" + "A".repeat(43),
    created: "2026-12-27T10:00:00.123456Z",
    disabled: "2026-12-27T10:01:00.234567Z"
  };
  const body = { machine: randomUUID(), run: runId, rows: [row] };
  const history = parseHistory(
    JSON.stringify({ ...body, sha256: digest(JSON.stringify(body)) }),
    body.machine
  );
  const client = postgres();
  try {
    // 仅调用仓库实际依赖的序列化器，不向数据库发请求。
    expect(client.options.serializers[1184]?.(row.created)).toBe("2026-12-27T10:00:00.123Z");
    const tx = vi
      .fn()
      .mockResolvedValueOnce([{ fresh: true }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...row, clean: true }]);
    await restoreHistory(tx as unknown as postgres.TransactionSql, history);
    const [parts, ...params] = tx.mock.calls[1] as [TemplateStringsArray, ...unknown[]];
    expect(params).toEqual([row.deviceId, row.fingerprint, row.created, row.disabled]);
    expect(parts.slice(-2).every((part) => part.startsWith("::text::timestamptz"))).toBe(true);
  } finally {
    await client.end();
  }
});
it("回收确认与启动输入分帧，空输入、提前确认、超长和中断均不能放行", async () => {
  const stream = (...s: string[]) => Readable.from(s.map((v) => Buffer.from(v)));
  await expect(receive(stream("a", "b\n"), 3)).resolves.toBe("ab");
  for (const s of ["", "ab", "ab\n\n", "a\nb", "abc\n"])
    await expect(receive(stream(s), 3)).rejects.toThrow();
});
it("跨机消息绑定运行号、桌面账号、顺序和阶段，拒绝重复、越序及夹带字段", () => {
  const frame = { run: runId, actor: "a", n: 4, phase: "codes", body: true };
  const read = (changes: Record<string, unknown>) =>
    decode(JSON.stringify({ ...frame, ...changes }), runId, "a", 4, "codes");
  expect(read({})).toBe(true);
  for (const change of [
    { run: "00".repeat(12) },
    { actor: "b" },
    { n: 3 },
    { n: 5 },
    { phase: "begin" },
    { extra: true },
    { body: "x".repeat(8192) }
  ]) {
    expect(() => read(change)).toThrow();
  }
});
it("开场只接收各自的夹具编号，拒绝携带材料、凭据或把授权书当作隔离对照", () => {
  const ids = {
    account: randomUUID(),
    tenant: randomUUID(),
    project: randomUUID(),
    chapter: randomUUID(),
    denied: [randomUUID(), randomUUID()]
  };
  expect(identifiers.parse(ids)).toEqual(ids);
  expect(() => identifiers.parse({ ...ids, denied: [ids.project, randomUUID()] })).toThrow();
  expect(() => identifiers.parse({ ...ids, draft: "sample" })).toThrow();
  expect(() => identifiers.parse({ ...ids, setup: "test" })).toThrow();
  expect(() => publicCert.parse("-----BEGIN PRIVATE KEY-----\nYQ==\n-----END PRIVATE KEY-----")).toThrow();
});
it("交互检查只允许本轮对应的普通桌面用户，不得改用管理员或另一账号", () => {
  for (const user of ["nm-lab-a", "nm-lab-b"]) {
    expect(desktopRoot(runId, user, user)).toBe(join(base, "runs", runId, user));
    expect(() => desktopRoot("../" + runId, user, user)).toThrow();
    expect(() => desktopRoot(runId, user, "Administrator")).toThrow();
  }
  expect(() => desktopRoot(runId, "nm-lab-a", "nm-lab-b")).toThrow();
  expect(() => desktopRoot(runId, "other", "other")).toThrow();
});
it("界面故障区分目录输入、定位、默认动作和超时，未知错误不透出原消息", () => {
  expect(desktopFailure(24)).toBe("set-path");
  expect(desktopFailure(125)).toBe("read-path-timeout");
  expect(desktopFailure(126)).toBe("inspect-timeout");
  expect(desktopFailure(428)).toBe("inspect-click-invalid");
  expect(desktopFailure(515)).toBe("confirm-com");
  expect(desktopFailure(null)).toBe("timeout");
  for (const bad of ["input text", 700, -1, 428.5, NaN]) expect(desktopFailure(bad)).toBe("driver");
});
const ports = { postgres: 15432, valkey: 16379, gitea: 13001 };
it("登记套接字必须完成属组和权限设置，普通文件和错误属主不能冒充登记服务", () => {
  const socket = { uid: 0, gid: 1001, mode: 0o140660, isSocket: () => true };
  expect(registrarReady(undefined, 1001)).toBe(false);
  expect(registrarReady({ ...socket, gid: 0 }, 1001)).toBe(false);
  expect(registrarReady({ ...socket, mode: 0o140666 }, 1001)).toBe(false);
  expect(() => registrarReady({ ...socket, uid: 1001 }, 1001)).toThrow();
  expect(() => registrarReady({ ...socket, isSocket: () => false }, 1001)).toThrow();
  expect(registrarReady(socket, 1001)).toBe(true);
});
it("数据层使用固定镜像、回环端口和独立卷，凭据不进入命令和标签", () => {
  const { db, spec, secrets } = dataPlan(runId, ports);
  const next = dataPlan("cd".repeat(12), ports);
  expect(db).not.toBe(next.db);
  expect(spec.name).not.toBe(next.spec.name);
  expect(secrets.postgres === next.secrets.postgres || secrets.valkey === next.secrets.valkey).toBe(false);
  const dev = readFileSync("deploy/docker-compose.dev.yml", "utf8");
  expect(Object.keys(spec.services)).toEqual(services);
  expect(Object.keys(spec.volumes)).toHaveLength(4);
  const project = { "com.docker.compose.project": spec.name };
  const owned = [spec.networks.default, ...Object.values(spec.volumes), ...Object.values(spec.services)];
  for (const resource of owned) checkOwnership(runId, { ...project, ...resource.labels });
  for (const name of services) {
    const { environment, ...service } = spec.services[name];
    expect(dev).toContain("@sha256:" + images[name]);
    expect(service.image).toBe("nm348/" + name + ":" + images[name]);
    expect(service.pull_policy).toBe("never");
    expect(service.ports).toEqual([
      {
        host_ip: "127.0.0.1",
        published: String(ports[name]),
        protocol: "tcp",
        target: { postgres: 5432, valkey: 6379, gitea: 3000 }[name]
      }
    ]);
    expect(service).not.toHaveProperty("privileged");
    for (const mount of service.volumes) expect(mount).toMatch(/^(pg|cache|repos|config):\//u);
    expect(Object.keys(environment).length).toBeGreaterThan(0);
    for (const value of Object.values(secrets)) expect(JSON.stringify(service).includes(value)).toBe(false);
  }
});
it("拒绝无归属、跨轮或同项目异标签的回收，以及冲突端口与保留配对端口", () => {
  const labels = { [marker]: runId, "com.docker.compose.project": "nm348-" + runId };
  for (const bad of [
    {},
    { [marker]: runId },
    { ...labels, [marker]: "cd".repeat(12) },
    { ...labels, "com.docker.compose.project": "other" }
  ]) {
    expect(() => {
      checkOwnership(runId, bad);
    }).toThrow();
  }
  for (const port of [22, ports.valkey, 43627, 65536, 5432.1]) {
    expect(() => dataPlan(runId, { ...ports, postgres: port })).toThrow();
  }
  expect(() => dataPlan("../other", ports)).toThrow();
});

it("来宾空间不足时在启动安装前阻塞，不计入业务失败", () => {
  expect(() => {
    checkCapacity(26656768n, [100000000n, 0n, 1234n]);
  }).toThrow(Blocked);
  checkCapacity(100001234n, [100000000n, 0n, 1234n]);
  expect(() => {
    checkCapacity(10n, []);
  }).toThrow();
});
it("核对完整实例 UUID，机器名相同也不能替代原虚拟机", () => {
  const id = randomUUID();
  const name = "nm-" + id.slice(0, 8);
  expect(() => {
    checkMachine(id, id.toUpperCase(), name.toUpperCase());
  }).not.toThrow();
  const another = id.slice(0, -1) + (id.endsWith("0") ? "1" : "0");
  expect(() => {
    checkMachine(id, another, name);
  }).toThrow();
  expect(() => {
    checkMachine(id, id, "other");
  }).toThrow();
  expect(() => {
    checkMachine("", "", "nm-");
  }).toThrow();
});
it("双作者夹具在同名书上使用独立标记，拒绝换书、默认工作区和跨轮数据", () => {
  const data = newDataset(runId);
  expect(data.a.book.title).toEqual(data.b.book.title);
  expect(data.a.book.draft).not.toEqual(data.b.book.draft);
  expect(data.a.tenant).not.toBe(data.b.tenant);
  expect(() => verifyDataset({ run: runId }, { ...data, a: { ...data.a, book: data.b.book } })).toThrow();
  expect(() =>
    verifyDataset({ run: runId }, { ...data, b: { ...data.b, workspace: data.b.workspace + "的工作区" } })
  ).toThrow();
  expect(() => verifyDataset({ run: "12".repeat(12) }, data)).toThrow();
});
it("Linux 原站单独打包无需 Windows 执行器或 MCP 客户端", async () => {
  const { metafile } = await build({
    entryPoints: ["scripts/cross-machine/origin.ts", "scripts/cross-machine/origin-live.ts"],
    outdir: "out",
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    metafile: true,
    write: false
  });
  const inputs = Object.keys(metafile.inputs).map((path) => path.replaceAll("\\", "/"));
  expect(inputs).toContain("scripts/cross-machine/origin-browser.ts");
  for (const file of ["desktop", "workbench", "client"]) {
    expect(inputs).not.toContain("scripts/cross-machine/" + file + ".ts");
  }
  const dependencies = Object.values(metafile.outputs).flatMap((file) =>
    file.imports.map((item) => item.path)
  );
  expect(dependencies).toContain("playwright-core");
  expect(dependencies.some((name) => name.startsWith("@modelcontextprotocol/"))).toBe(false);
});
it("批次执行器包含真实租约且只留指定浏览器依赖，不能从来宾加载可选摘要扩展", async () => {
  const digest = "./scripts/cross-machine/no-redis-digest.ts";
  const script = readFileSync("scripts/cross-machine/pack-batch.sh", "utf8");
  expect(script).toContain("--alias:@node-rs/xxhash=" + digest);
  const { metafile } = await build({
    entryPoints: ["scripts/cross-machine/origin-live.ts"],
    alias: { "@node-rs/xxhash": digest },
    external: ["playwright-core"],
    bundle: true,
    platform: "node",
    target: "node26",
    format: "esm",
    metafile: true,
    write: false
  });
  const inputs = Object.keys(metafile.inputs).map((p) => p.replaceAll("\\", "/"));
  expect(inputs).toContain("packages/core/src/services/chapter-stream-lease.ts");
  expect(inputs).toContain(digest.slice(2));
  const external = Object.values(metafile.outputs)
    .flatMap((out) => out.imports.map((i) => i.path))
    .filter((p) => !isBuiltin(p));
  expect(external).toEqual(["playwright-core"]);
});
it("Linux 保留原机名，完整实例、普通身份、地址和主机公钥须逐一吻合", () => {
  const { lab } = fixture();
  const key = "ssh-ed25519 test";
  const pinned = { ...lab, hostKey: digest(key) };
  const identity = {
    instance: lab.linux.instance.replaceAll("-", ""),
    user: lab.linux.user,
    addresses: [lab.writer],
    publicKey: key + " ignored-comment"
  };
  verifyOriginHost(pinned, identity);
  for (const changed of [
    { instance: identity.instance.slice(0, 8) },
    { user: "root" },
    { addresses: ["127.0.0.1"] },
    { publicKey: key + "2" }
  ]) {
    expect(() => {
      verifyOriginHost(pinned, { ...identity, ...changed });
    }).toThrow();
  }
});
function fixture() {
  const lab = inventory.parse({
    slot: "a".repeat(24),
    windows: { instance: randomUUID(), user: "nm-lab-win" },
    windowsB: { instance: randomUUID(), user: "nm-lab-winb" },
    linux: { instance: randomUUID(), user: "nm-lab-linux" },
    writer: "192.168.42.20",
    version: "1.5.6",
    hostKey: "1".repeat(64),
    packages: { windows: "2".repeat(64), linux: "3".repeat(64) }
  });
  let active: Owner | undefined;
  const events: Event[] = [];
  const info = () => ({
    identity: lab,
    providers: ["mock"],
    budget: 0,
    devices: 0,
    leases: active ? 1 : 0,
    desktop: true,
    registrar: true,
    clock: Date.now()
  });
  const claim = (o: Owner) => ({
    owner: o,
    resources: resources(o.run),
    isolated: true,
    restricted: true,
    providers: ["mock"],
    budget: 0
  });
  const slot = {
    inspect: () => Promise.resolve(info()),
    reserve: vi.fn((o: Owner) => {
      active = o;
      return Promise.resolve();
    }),
    current: () => Promise.resolve(active && claim(active)),
    release: vi.fn((o: Owner) => {
      expect(active).toEqual(o);
      active = undefined;
      return Promise.resolve();
    })
  };
  return {
    lab,
    slot,
    info,
    claim,
    events,
    write: (e: Event) => {
      events.push(e);
    }
  };
}
it("两包两轮均使用独立资源，回收后才允许再次申请", async () => {
  const { lab, slot, events, write } = fixture();
  await runMatrix(lab, slot, write, () => Promise.resolve());
  const claims = slot.reserve.mock.calls.map(([o]) => o);
  expect(new Set(claims.map((o) => o.run)).size).toBe(4);
  expect(claims.map((o) => [o.build, o.round])).toEqual([
    ["windows", 1],
    ["linux", 1],
    ["windows", 2],
    ["linux", 2]
  ]);
  expect(events.filter((e) => e.step === "cleanup" && e.result === "passed")).toHaveLength(4);
});
it("目标、清洁度和费用逐项偏离均在申请前停止", async () => {
  const { lab, info, slot, write } = fixture();
  for (const diff of [
    { identity: { ...lab, writer: "10.1.1.1" } },
    { identity: { ...lab, windows: lab.linux } },
    { identity: { ...lab, windowsB: lab.windows } },
    { identity: { ...lab, version: "1.0.1" } },
    { identity: { ...lab, hostKey: "0".repeat(64) } },
    { leases: 1 },
    { devices: 1 },
    { providers: ["mock", "live"] },
    { budget: 1 },
    { desktop: false },
    { registrar: false },
    { clock: NaN }
  ]) {
    await expect(
      runMatrix(lab, { ...slot, inspect: () => Promise.resolve({ ...info(), ...diff }) }, write, () =>
        Promise.resolve()
      )
    ).rejects.toThrow();
  }
  expect(slot.reserve).not.toHaveBeenCalled();
  expect(slot.release).not.toHaveBeenCalled();
  expect(() => {
    verifySlot(lab, { ...info(), cookie: "secret" });
  }).toThrow();
});
it("跨轮、越界路径、真实供应商与错角色拒绝释放", async () => {
  const { lab, slot, claim } = fixture();
  const own = allocate(lab, "linux", 1);
  const good = claim(own);
  for (const diff of [
    { owner: allocate(lab, "linux", 1) },
    { isolated: false },
    { restricted: false },
    { providers: ["live"] },
    ...Object.keys(good.resources).map((k) => ({ resources: { ...good.resources, [k]: "../trial" } }))
  ]) {
    await expect(
      recover(lab, own, { ...slot, current: () => Promise.resolve({ ...good, ...diff }) })
    ).rejects.toThrow();
    expect(() => {
      verifyLease(own, { ...good, ...diff });
    }).toThrow();
  }
  expect(slot.release).not.toHaveBeenCalled();
});
it("申请响应丢失按原号回收，不重投，日志无原始异常", async () => {
  const { lab, slot, events, write } = fixture();
  const reserve = vi.fn(async (o: Owner) => {
    await slot.reserve(o);
    throw Error("NEVER_REPORT_SECRET");
  });
  await expect(runMatrix(lab, { ...slot, reserve }, write, () => Promise.resolve())).rejects.toThrow(
    "隔离测试步骤失败"
  );
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(slot.release).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(events)).not.toContain("NEVER_REPORT_SECRET");
  expect(events.at(-1)).toMatchObject({ step: "cleanup", result: "passed" });
});
it("中断后可按原归属清退，报告区分环境阻塞与失败", async () => {
  const { lab, slot, events, write } = fixture();
  const lease = allocate(lab, "windows", 1);
  await slot.reserve(lease);
  await recover(lab, lease, slot);
  await expect(
    runMatrix(lab, slot, write, async (_lease, check) => {
      await check("origin", () => Promise.reject(new Blocked()));
    })
  ).rejects.toThrow(Blocked);
  expect(events.some((e) => e.result === "blocked")).toBe(true);
  expect(slot.release).toHaveBeenCalledTimes(2);
});
it("清退响应成功但资源还在，停止后续批次", async () => {
  const { lab, slot, events, write } = fixture();
  await expect(
    runMatrix(lab, { ...slot, release: () => Promise.resolve() }, write, () => Promise.resolve())
  ).rejects.toThrow();
  expect(events.at(-1)).toMatchObject({ step: "cleanup", result: "failed" });
  expect(slot.reserve).toHaveBeenCalledTimes(1);
});
it("同名双租户和同租户双书须同时在场，账号、材料、设备、归属按本轮比对", () => {
  const { lab } = fixture();
  const o = allocate(lab, "linux", 2);
  const book = (key: "a" | "b" | "second") => ({
    ...sample(o.run, key),
    project: randomUUID(),
    chapter: randomUUID()
  });
  const person = (key: "a" | "b") => ({
    account: randomUUID(),
    tenant: randomUUID(),
    workspace: "nm-" + key + "-" + o.run,
    email: "nm-" + key + "-" + o.run + "@example.invalid",
    book: book(key)
  });
  const input = { a: person("a"), b: person("b"), second: book("second") };
  const data = verifyDataset(o, input);
  expect(data.a.book.title).toBe(data.b.book.title);
  expect(data.a.book.draft).not.toBe(data.b.book.draft);
  for (const b of [
    { tenant: data.a.tenant },
    { email: "author@example.org" },
    { book: data.a.book },
    { book: { ...data.b.book, draft: data.a.book.draft } }
  ]) {
    expect(() => verifyDataset(o, { ...input, b: { ...data.b, ...b } })).toThrow();
  }
  const devices = { a: randomUUID(), b: randomUUID() };
  const row = (k: "a" | "b") => ({
    account: data[k].account,
    tenant: data[k].tenant,
    device: devices[k],
    projects: k === "a" ? [data.second.project, data.a.book.project] : [data.b.book.project]
  });
  const view = { run: o.run, a: row("a"), b: row("b"), admin: false, devices: 2 };
  verifyBindings(o, data, devices, view);
  for (const diff of [
    { admin: true },
    { devices: 3 },
    { run: "0".repeat(24) },
    { b: { ...view.b, device: devices.a } },
    { a: { ...view.a, projects: [data.second.project, data.b.book.project] } }
  ]) {
    expect(() => {
      verifyBindings(o, data, devices, { ...view, ...diff });
    }).toThrow();
  }
});
it("对照命令返回拒绝但发生副作用时不可通过", async () => {
  const { lab } = fixture();
  const o = allocate(lab, "windows", 1);
  const before = { versions: 1, contributions: 0, events: 4, tasks: 0, decisions: 0, usage: 0 };
  for (const k of Object.keys(before)) {
    const observe = vi
      .fn()
      .mockResolvedValueOnce(before)
      .mockResolvedValueOnce({ ...before, [k]: 5 });
    await expect(unchanged({ observe }, o, "a", () => Promise.resolve())).rejects.toThrow();
    expect(observe).toHaveBeenCalledTimes(2);
  }
});
it("旧码、设置码、设备码形状与刷新必须分别匹配", () => {
  const x = { pairing: "ABCD-EFGH", setup: "A".repeat(22), old: "B".repeat(22) };
  expect(codes.safeParse(x).success).toBe(true);
  for (const diff of [
    { old: x.setup },
    { setup: x.pairing },
    { pairing: x.setup },
    { pairing: "A".repeat(43) }
  ])
    expect(codes.safeParse({ ...x, ...diff }).success).toBe(false);
});
it("报告介质损坏仍按已核验的归属清理", async () => {
  const { lab, slot } = fixture();
  await expect(
    runMatrix(
      lab,
      slot,
      (e) => {
        if (e.step === "verify" || e.step === "cleanup") throw Error("journal");
      },
      () => Promise.resolve()
    )
  ).rejects.toThrow();
  expect(slot.release).toHaveBeenCalledTimes(1);
});
it("只允许最后一个未回收的完整清单，拒绝残行、夹带的隐私字段和路径跳转", () => {
  const { lab } = fixture();
  const owner = allocate(lab, "windows", 1);
  const row = { owner, step: "reserve", result: "started", at: new Date().toISOString() };
  const one = JSON.stringify(row) + "\n";
  expect(parseLog(one + '{"partial":')).toEqual(owner);
  expect(() => parseLog(JSON.stringify({ ...row, cookie: "sensitive" }) + "\n")).toThrow();
  expect(() =>
    parseLog(one + JSON.stringify({ ...row, step: "cleanup", result: "passed" }) + "\n")
  ).toThrow();
  expect(() => logPath("reports", "../trial")).toThrow();
});
it("真实文件报告不泄露外部异常，回收失败可按同一清单独立恢复", async () => {
  const { lab, slot } = fixture();
  const root = mkdtempSync(join(tmpdir(), "nm-lab-report-"));
  const denied = () => Promise.reject(Error("PRIVATE_TEST_VALUE"));
  try {
    const { id, result } = await readOnlyReport(root, lab, {
      ...slot,
      fixtures: denied,
      release: denied,
      observe: denied,
      finish: denied,
      worker: () => {
        throw Error();
      },
      restart: denied,
      bindings: denied,
      issue: denied
    });
    expect(result).toBe("failed");
    for (const path of [logPath(root, id), join(root, id + ".txt")])
      expect(readFileSync(path, "utf8")).not.toContain("PRIVATE_TEST_VALUE");
    await resumeCleanup(root, id, lab, slot);
    await expect(resumeCleanup(root, id, lab, slot)).rejects.toThrow();
    expect(slot.release).toHaveBeenCalledTimes(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("子进程提前结束或乱序不能作为完整场景", async () => {
  const check: Check = (_name, action) => action();
  const expected = ["pair", "password"];
  await expect(requiredSteps(check, expected, () => Promise.resolve())).rejects.toThrow();
  await expect(
    requiredSteps(check, expected, (step) => step("password", () => Promise.resolve()))
  ).rejects.toThrow();
  await requiredSteps(check, expected, async (step) => {
    await step("pair", () => Promise.resolve());
    await step("password", () => Promise.resolve());
  });
});
