/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在隔离数据库中准备虚构工作台作者、匹配的设备和仅当次测试使用的设置材料。
 */
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { CliFixture } from "./cli-fixture.ts";
import { device, entry } from "./cli-session-fixture.ts";

export async function webDevice(f: CliFixture) {
  const a = await f.author();
  const d = await device(f, "Windows", entry("codex", "independent"));
  const hash = (x: string) => createHash("sha256").update(x).digest("hex");
  await f.admin`SELECT public.cli_bind_device_account(${d.deviceId},${a.tenantId},${a.userId},${hash(a.token)})`;
  const setup = randomBytes(16).toString("base64url");
  const password = randomBytes(20).toString("hex");
  const email = z.email().parse((await f.admin`SELECT email FROM users WHERE id=${a.userId}`)[0]?.["email"]);
  await f.admin`SELECT * FROM public.issue_author_setup(${a.tenantId},${a.userId},null,${hash(setup)})`;
  const binding = {
    device: d.deviceId,
    account: a.userId,
    tenant: a.tenantId,
    fingerprint: "fixture-" + d.deviceId,
    instance: "trial",
    generation: "1"
  };
  return { a, binding, setup, email, password, device: d };
}
