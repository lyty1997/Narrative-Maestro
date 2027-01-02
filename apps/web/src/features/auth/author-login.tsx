/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在已配对工作台中区分首次设密与日常登录，凭据不进入持久状态。
 */

import * as React from "react";
import { useAuthSession } from "./provider.tsx";
import styles from "./author-login.module.css";

export function AuthorLogin() {
  const auth = useAuthSession();
  const [setup, choose] = React.useState(false);
  const [message, setMessage] = React.useState("");
  const error = auth.state.kind === "anonymous" && auth.state.error !== undefined;
  function submit(e: React.SubmitEvent<HTMLFormElement>) {
    e.preventDefault();
    const fields = new FormData(e.currentTarget);
    const get = (name: string) => {
      const value = fields.get(name);
      return typeof value === "string" ? value : "";
    };
    const password = get("password");
    const code = get("code").trim();
    const size = Array.from(password).length;
    if (size < 15 || size > 128) {
      setMessage("密码长度须为 15 至 128 个字符。");
      return;
    }
    if (setup && !/^[a-zA-Z0-9_-]{22}$/u.test(code)) {
      setMessage("请填写管理员签发的 22 位设置码。");
      return;
    }
    if (setup && password !== get("confirm")) {
      setMessage("两次输入的密码不一致。");
      return;
    }
    setMessage("");
    void auth.login({ email: get("email").trim(), password, ...(setup ? { setup_code: code } : {}) });
  }
  return (
    <main className={styles["desk"]}>
      <section className={styles["card"]} aria-labelledby="author-title">
        <div className={styles["mast"]}>
          <strong>Narrative Maestro</strong>
          <span>写作机已连接</span>
        </div>
        <h1 id="author-title">{setup ? "设置作者密码" : "登录创作工作台"}</h1>
        <p>
          {setup
            ? "请联系写作机管理员，在写作机网页「设置 → 账号管理」生成一次性设置码。30 分钟内有效。"
            : "请使用这台写作机上的作者账号。登录后由你决定哪些作品可以分享。"}
        </p>
        <form key={String(setup)} onSubmit={submit} method="post">
          <label>
            作者邮箱
            <input required type="email" name="email" autoComplete="username" maxLength={254} />
          </label>
          {setup && (
            <label>
              一次性设置码
              <input
                required
                type="password"
                name="code"
                autoComplete="off"
                placeholder="请勿填写设备配对码"
              />
            </label>
          )}
          <label>
            {setup ? "新密码" : "密码"}
            <input
              required
              type="password"
              name="password"
              autoComplete={setup ? "new-password" : "current-password"}
              placeholder={setup ? "15 至 128 个字符" : undefined}
            />
          </label>
          {setup && (
            <label>
              确认密码
              <input required type="password" name="confirm" autoComplete="new-password" />
            </label>
          )}
          {(message || error) && (
            <div role="alert">{message || "登录未完成。请核对邮箱、密码或设置码。多次失败请稍后再试。"}</div>
          )}
          <button type="submit">{setup ? "设置密码并进入工作台" : "登录"}</button>
        </form>
        <button
          type="button"
          onClick={() => {
            setMessage("");
            choose(!setup);
          }}
        >
          {setup ? "已有密码，返回登录" : "首次登录，设置密码"}
        </button>
      </section>
    </main>
  );
}
