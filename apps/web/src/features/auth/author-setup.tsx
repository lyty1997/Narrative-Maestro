/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：原站本人首次设密的状态核对、一次交付与补发。切换会话或离开时清除明文。
 */

import * as React from "react";
import { z } from "zod";
import { UuidSchema } from "@narrative-maestro/shared";
import { ApiError, defineEndpoint, requestJson } from "../../api/client.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { useAuthSession } from "./provider.tsx";
import styles from "./author-setup.module.css";

const path = () => "/api/v1/account/author-setup";
const deadline = z.iso.datetime();
const version = z.uuid();
const pending = z.strictObject({ state: z.literal("pending"), version, expires_at: deadline });
const status = z.union([
  pending,
  pending.extend({ state: z.literal("expired") }),
  z.strictObject({ state: z.enum(["unset", "configured"]), version: z.null(), expires_at: z.null() })
]);
const query = defineEndpoint({
  method: "GET",
  path,
  requestSchema: z.strictObject({}),
  responseSchema: status,
  policy: { csrf: "none", idempotency: "forbidden", response: "json" }
});
const issue = defineEndpoint({
  method: "POST",
  path,
  requestSchema: z.strictObject({
    expected_user_id: UuidSchema,
    expected_tenant_id: UuidSchema,
    expected_version: version.nullable()
  }),
  body: (value) => value,
  responseSchema: pending.extend({ setup_code: z.string().regex(/^[A-Za-z0-9_-]{22}$/u) }),
  policy: { csrf: "required", idempotency: "forbidden", response: "json" }
});
interface Identity {
  account: string;
  tenant: string;
  email: string;
  workspace: string;
}
type Status = z.infer<typeof status>;
const date = (value: string) => new Date(value).toLocaleString("zh-CN", { hour12: false });

export function SetupSection({ children }: { children: React.ReactNode }) {
  const { state } = useAuthSession();
  if (state.kind !== "authenticated") return null;
  const { tenant, user } = state.session;
  return (
    <Settings
      key={tenant.id + ":" + user.id}
      account={user.id}
      tenant={tenant.id}
      workspace={tenant.name}
      email={user.email}
    >
      {children}
    </Settings>
  );
}

function Settings({ children, ...who }: Identity & { children: React.ReactNode }) {
  const [account, select] = React.useState(false);
  const [view, show] = React.useState<Status | "loading" | "failed" | "hidden">("loading");
  const [refresh, reload] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    const life = new AbortController();
    const signal = AbortSignal.any([life.signal, AbortSignal.timeout(12000)]);
    show("loading");
    void requestJson(query, { input: {}, context: createQueryOperationContextOwner()(signal) }).then(
      ({ data }) => {
        if (!life.signal.aborted) show(data);
      },
      (error: unknown) => {
        if (life.signal.aborted) return;
        if (error instanceof ApiError && error.httpStatus === 404) {
          select(false);
          show("hidden");
        } else show("failed");
      }
    );
    return () => {
      life.abort();
    };
  }, [refresh]);
  return (
    <>
      {(typeof view !== "string" || (account && view !== "hidden")) && (
        <div className={styles["switch"]} role="group" aria-label="设置分类">
          <button
            type="button"
            aria-pressed={!account}
            onClick={() => {
              select(false);
            }}
          >
            设备连接
          </button>
          <button
            type="button"
            aria-pressed={account}
            onClick={() => {
              if (!account) {
                show("loading");
                select(true);
                reload();
              }
            }}
          >
            账号管理
          </button>
        </div>
      )}
      <div hidden={account}>{children}</div>
      {!account && view === "failed" && (
        <p role="status">
          暂时无法读取账号设置。{" "}
          <button type="button" onClick={reload}>
            重试
          </button>
        </p>
      )}
      {account &&
        (typeof view === "string" ? (
          <p role="status">
            {view === "failed" ? (
              <>
                暂时无法核对账号状态。{" "}
                <button type="button" onClick={reload}>
                  重新查询
                </button>
              </>
            ) : (
              "正在核对账号…"
            )}
          </p>
        ) : (
          <Account
            {...who}
            state={view}
            reload={() => {
              show("loading");
              reload();
            }}
          />
        ))}
    </>
  );
}
function Account({
  account,
  tenant,
  workspace,
  email,
  state,
  reload
}: Identity & { state: Status; reload: () => void }) {
  const [phase, change] = React.useState<"ready" | "confirm" | "saving" | "unknown">("ready");
  const [shown, reveal] = React.useState<{ setup_code: string; expires_at: string }>();
  const live = React.useRef<AbortController | null>(null);
  const [now, tick] = React.useState(() => Date.now());
  React.useEffect(() => {
    const close = () => {
      live.current?.abort();
      reveal(undefined);
      change("unknown");
    };
    window.addEventListener("pagehide", close);
    return () => {
      window.removeEventListener("pagehide", close);
      live.current?.abort();
    };
  }, []);
  const expiry = shown?.expires_at ?? state.expires_at;
  React.useEffect(() => {
    if (!expiry) return;
    const ms = Date.parse(expiry) - Date.now();
    const timer = setTimeout(
      () => {
        tick(Date.now());
        reveal(undefined);
        if (shown) reload();
      },
      Math.max(0, ms)
    );
    return () => {
      clearTimeout(timer);
    };
  }, [expiry, shown, reload]);
  async function submit() {
    if (live.current || state.state === "configured") return;
    const controller = new AbortController();
    live.current = controller;
    change("saving");
    let sent = false;
    try {
      const { data } = await requestJson(issue, {
        input: { expected_user_id: account, expected_tenant_id: tenant, expected_version: state.version },
        context: createQueryOperationContextOwner()(
          AbortSignal.any([controller.signal, AbortSignal.timeout(12000)])
        ),
        assertActive(stage) {
          controller.signal.throwIfAborted();
          if (stage === "sending") {
            if (sent) throw Error("请重新核对设置码状态");
            sent = true;
          }
        }
      });
      if (controller.signal.aborted) return;
      if (Date.parse(data.expires_at) <= Date.now()) throw Error();
      reveal(data);
      change("ready");
    } catch {
      if (!controller.signal.aborted) change("unknown");
    }
  }
  const label =
    state.state === "configured"
      ? "已设密"
      : state.state === "unset"
        ? "未签发"
        : state.state === "expired" || Date.parse(state.expires_at ?? "") <= now
          ? "已过期"
          : "已签发";
  return (
    <section className={styles["panel"]} aria-label="首次设置密码">
      <div className={styles["headline"]}>
        <h3>Windows 登录密码</h3>
        <span>{phase === "unknown" ? "待核实" : shown ? "已签发" : label}</span>
      </div>
      <dl>
        <dt>作者账号</dt>
        <dd>{email}</dd>
        <dt>工作空间</dt>
        <dd>{workspace}</dd>
      </dl>
      {shown ? (
        <div className={styles["result"]}>
          <strong>一次性设置码</strong>
          <code translate="no">{shown.setup_code}</code>
          <p>有效至 {date(shown.expires_at)}（本机时间）</p>
          <p>仅显示这一次。请在 Windows 工作台的「首次登录，设置密码」中输入，不要发送给助手。</p>
          <button
            type="button"
            onClick={() => {
              reveal(undefined);
              reload();
            }}
          >
            已完成，隐藏设置码
          </button>
        </div>
      ) : state.state === "configured" ? (
        <p>密码已设置。请在 Windows 工作台直接使用邮箱和密码登录。</p>
      ) : phase === "unknown" ? (
        <div role="alert">
          <p>暂时无法确认签发结果。先查询状态，未收到设置码时再决定是否重新生成。</p>
          <button type="button" onClick={reload}>
            查询状态
          </button>
        </div>
      ) : (
        <>
          <p>仅用于首次设置密码，30 分钟内有效。不会连接设备或分享作品。</p>
          {state.expires_at && <p>上次签发截止时间为 {date(state.expires_at)}（本机时间）。</p>}
          {phase === "ready" ? (
            <div className={styles["actions"]}>
              <button
                className={styles["go"]}
                type="button"
                onClick={() => {
                  change("confirm");
                }}
              >
                {state.version ? "重新生成" : "生成一次性设置码"}
              </button>
              <button type="button" onClick={reload}>
                刷新状态
              </button>
            </div>
          ) : (
            <>
              <p role="status">
                请核对上方账号和工作空间。
                {state.version ? "重新生成后，旧码立即失效。" : "确认后仅显示一次。"}
              </p>
              <div className={styles["actions"]}>
                <button
                  type="button"
                  disabled={phase === "saving"}
                  className={styles["go"]}
                  onClick={() => void submit()}
                >
                  {phase === "saving" ? "正在生成…" : "确认生成"}
                </button>
                <button
                  type="button"
                  disabled={phase === "saving"}
                  onClick={() => {
                    change("ready");
                  }}
                >
                  取消
                </button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
