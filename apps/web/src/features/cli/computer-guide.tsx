"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：按作者会话管理一次性设备配对，作品授权保持独立。
 */

import * as React from "react";
import { SetupSection } from "../auth/author-setup.tsx";
import styles from "./assistant.module.css";

import { z } from "zod";
import { defineEndpoint, requestJson } from "../../api/client.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";

const path = () => "/api/v1/cli-device-pairing";
const write = { csrf: "required", idempotency: "forbidden", response: "json" } as const;
const state = z.strictObject({
  ready: z.boolean(),
  hosts: z.array(z.ipv4()),
  id: z.uuid().nullable(),
  failed: z.boolean(),
  phase: z.enum(["idle", "waiting", "registering", "pending", "connected"]),
  device: z.string().nullable()
});
const opened = z.strictObject({
  id: z.uuid(),
  host: z.ipv4(),
  port: z.int(),
  expires: z.int(),
  code: z.string().regex(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/u)
});
const query = defineEndpoint({
  method: "GET",
  path,
  requestSchema: z.strictObject({}),
  responseSchema: state,
  policy: { ...write, csrf: "none" }
});
const start = defineEndpoint({
  method: "POST",
  path,
  requestSchema: z.strictObject({ host: z.ipv4() }),
  body: (b) => b,
  responseSchema: opened,
  policy: write
});
const cancel = defineEndpoint({
  method: "DELETE",
  path,
  requestSchema: z.strictObject({ id: z.uuid() }),
  body: (b) => b,
  responseSchema: z.strictObject({ cancelled: z.literal(true) }),
  policy: write
});
const context = () => createQueryOperationContextOwner()(AbortSignal.timeout(12000));

function DeviceCode({ active }: { active: z.infer<typeof opened> }) {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  const left = Math.ceil((active.expires - now) / 1000);
  if (left <= 0) return <p role="status">配对码已过期。</p>;
  return (
    <div className={styles["stack"]}>
      <p>在新电脑打开 Narrative Maestro 的「连接写作机」，输入以下设备配对码。</p>
      <strong className={styles["deviceCode"]}>{active.code}</strong>
      <p>
        剩余 {Math.floor(left / 60)} 分 {left % 60} 秒。仅限本人使用，切勿发给助手。
      </p>
      <details>
        <summary>没有自动发现写作机？</summary>
        <p>
          请在新电脑的连接窗口输入{" "}
          <code>
            {active.host}:{active.port}
          </code>
          。
        </p>
      </details>
    </div>
  );
}

function PairPanel() {
  const [status, update] = React.useState<z.infer<typeof state>>();
  const [active, show] = React.useState<z.infer<typeof opened>>();
  const [selected, choose] = React.useState("");
  const [error, fail] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const activeId = React.useRef<string | null>(null);
  const epoch = React.useRef(0);
  const alive = React.useRef(true);
  const host = status?.hosts.find((h) => h === selected) ?? status?.hosts[0];
  const assembling = status && ["registering", "pending", "waiting"].includes(status.phase);
  const refresh = React.useCallback(async () => {
    const ticket = ++epoch.current;
    try {
      const { data } = await requestJson(query, { input: {}, context: context() });
      if (!alive.current || ticket !== epoch.current) return;
      update(data);
      if (data.phase !== "waiting" || data.id !== activeId.current) show(undefined);
      if (data.phase === "idle" || data.phase === "connected") activeId.current = null;
    } catch {
      if (alive.current && ticket === epoch.current) {
        show(undefined);
        fail("未能查询设备状态，请检查登录和写作服务。");
      }
    }
  }, []);
  React.useEffect(() => {
    alive.current = true;
    void refresh();
    return () => {
      alive.current = false;
      epoch.current++;
      const id = activeId.current;
      if (id) void requestJson(cancel, { input: { id }, context: context() }).catch(() => undefined);
    };
  }, [refresh]);
  React.useEffect(() => {
    if (!assembling || busy) return;
    const timer = setTimeout(() => {
      void refresh();
    }, 1500);
    return () => {
      clearTimeout(timer);
    };
  }, [assembling, busy, refresh, status]);
  async function change() {
    if (busy) return;
    setBusy(true);
    fail("");
    epoch.current++;
    try {
      if (assembling && status.id) {
        await requestJson(cancel, { input: { id: status.id }, context: context() });
        activeId.current = null;
        show(undefined);
      } else if (host) {
        const { data } = await requestJson(start, { input: { host }, context: context() });
        if (!alive.current) {
          await requestJson(cancel, { input: { id: data.id }, context: context() });
          return;
        }
        activeId.current = data.id;
        show(data);
      }
    } catch {
      fail("操作未确认。请核对当前连接状态和登记服务后重试。");
    } finally {
      if (alive.current) {
        await refresh();
        setBusy(false);
      }
    }
  }
  return (
    <div className={styles["stack"]}>
      <h3>连接新电脑</h3>
      <p>配对只连接设备。分享单本作品后，此设备上的助手共用你批准的范围。</p>
      {error && <p role="alert">{error}</p>}
      {status?.failed && <p role="alert">配对已结束，可能是验证码失效或连接中断。请重新连接。</p>}
      {status?.phase === "connected" && <p role="status">已连接到{status.device}。尚未分享作品。</p>}
      {status?.phase === "waiting" &&
        (active?.id === status.id ? (
          <DeviceCode key={active.id} active={active} />
        ) : (
          <p>已在其他页面开启配对。可取消后重试。</p>
        ))}
      {(status?.phase === "registering" || status?.phase === "pending") && (
        <p role="status">正在核对{status.device ?? "新电脑"}的连接…</p>
      )}
      {!assembling &&
        status &&
        (!status.ready ? (
          <p>
            请管理员检查本机协作和私网地址，并在 Linux 写作机本机启动{" "}
            <code>sudo ./maestro-writer pairing</code>。
          </p>
        ) : (
          <label>
            写作机地址{" "}
            <select
              value={host}
              onChange={(e) => {
                choose(e.target.value);
              }}
            >
              {status.hosts.map((h) => (
                <option key={h}>{h}</option>
              ))}
            </select>
          </label>
        ))}
      <div className={styles["buttons"]}>
        <button
          type="button"
          disabled={busy || (!assembling && !status?.ready)}
          className={styles["primary"]}
          onClick={() => {
            void change();
          }}
        >
          {assembling ? "取消配对" : status?.phase === "idle" && status.id ? "重新生成" : "连接新电脑"}
        </button>
        {(!status?.ready || error) && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              fail("");
              void refresh();
            }}
          >
            刷新
          </button>
        )}
      </div>
      <details>
        <summary>移除电脑或收回分享</summary>
        <p>
          在 Linux 写作机运行 <code>sudo ./maestro-writer remove</code>{" "}
          移除设备。只收回作品分享时，请进入作品的“外部助手”。书名查找许可可在项目列表单独收回。
        </p>
      </details>
    </div>
  );
}

export function ComputerGuide({ pairing = true }: Readonly<{ pairing?: boolean }> = {}): React.ReactElement {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <button
        type="button"
        className={styles["open"]}
        aria-haspopup="dialog"
        onClick={() => {
          setOpen(true);
          dialog.current?.showModal();
        }}
      >
        设置
      </button>
      <dialog
        ref={dialog}
        aria-label="设备与账号设置"
        className={styles["dialog"]}
        onClose={() => {
          setOpen(false);
        }}
      >
        <header className={styles["header"]}>
          <div>
            <span>设置</span>
            <h2>设备与账号</h2>
          </div>
          <button type="button" onClick={() => dialog.current?.close()}>
            关闭
          </button>
        </header>
        <div className={styles["body"]}>
          {open && (
            <SetupSection>
              {pairing ? (
                <PairPanel />
              ) : (
                <p>本机尚未启用设备连接。已指定的管理员可在「账号管理」中准备设置码。</p>
              )}
            </SetupSection>
          )}
        </div>
      </dialog>
    </>
  );
}
