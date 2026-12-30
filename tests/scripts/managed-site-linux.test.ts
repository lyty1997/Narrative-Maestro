/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证普通脚本不能启动专机服务，合成账号只能用于检查身份分离。
 */
import { expect, test } from "vitest";
import { checkDedicatedAccounts, installedSite } from "../../scripts/cross-machine/managed-site-linux.ts";

test("测试脚本没有受管入口，不得将普通进程视为已核准的专机程序", () => {
  expect(() => installedSite("/")).toThrow("隔离测试断言未满足");
});

test("准备、业务、传送身份必须分离，业务不能使用交互 shell 或附加组", () => {
  const prepare = { name: "lyty", uid: 1000, gid: 1000, dir: "/home/lyty", shell: "/bin/bash" };
  const service = {
    name: "nm-lab-writer",
    uid: 1001,
    gid: 1001,
    dir: "/home/nm-lab-writer",
    shell: "/usr/sbin/nologin"
  };
  const transport = {
    name: "transport",
    uid: 1002,
    gid: 1002,
    dir: "/nonexistent",
    shell: "/usr/sbin/nologin"
  };
  const check = (p = prepare, s = service, t = transport, g = "1001") => {
    checkDedicatedAccounts(p, s, t, g);
  };
  expect(() => {
    check();
  }).not.toThrow();
  expect(() => {
    check({ ...prepare, uid: 1003 });
  }).toThrow();
  expect(() => {
    check({ ...prepare, gid: 1001 });
  }).toThrow();
  expect(() => {
    check(prepare, { ...service, uid: 1000 });
  }).toThrow();
  expect(() => {
    check(prepare, { ...service, shell: "/bin/sh" });
  }).toThrow();
  expect(() => {
    check(prepare, service, prepare);
  }).toThrow();
  expect(() => {
    check(prepare, service, service);
  }).toThrow();
  expect(() => {
    check(prepare, service, transport, "1001 1000");
  }).toThrow();
});
