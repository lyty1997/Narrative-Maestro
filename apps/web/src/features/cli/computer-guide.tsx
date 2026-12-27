"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：只说明如何在本机准备受限连接，将设备设置和作品分享分开。
 */

import * as React from "react";
import styles from "./assistant.module.css";

export function ComputerGuide(): React.ReactElement {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const [steps, setSteps] = React.useState(false);
  const heading = React.useRef<HTMLHeadingElement>(null);
  const add = React.useRef<HTMLButtonElement>(null);
  React.useLayoutEffect(() => {
    if (dialog.current?.open) {
      if (steps) heading.current?.focus();
      else add.current?.focus();
    }
  }, [steps]);
  return (
    <>
      <button
        type="button"
        className={styles["open"]}
        aria-haspopup="dialog"
        onClick={() => {
          dialog.current?.showModal();
        }}
      >
        设置
      </button>
      <dialog
        ref={dialog}
        aria-label="外部助手"
        className={styles["dialog"]}
        onClose={() => {
          setSteps(false);
        }}
      >
        <header className={styles["header"]}>
          <div>
            <span>设置</span>
            <h2>外部助手</h2>
          </div>
          <button
            type="button"
            onClick={() => {
              dialog.current?.close();
            }}
          >
            关闭
          </button>
        </header>
        <div className={styles["body"]}>
          {steps ? (
            <div className={styles["stack"]}>
              <h3 ref={heading} tabIndex={-1}>
                添加电脑
              </h3>
              <p>请在运行 Narrative Maestro 的 Linux 写作机上操作。网页无法更改电脑设置。</p>
              <ol className={styles["steps"]}>
                <li>
                  <strong>先检查连接</strong>
                  <p>
                    核对写作机安装包后，在 <code>writer</code> 文件夹打开终端运行检查命令。
                  </p>
                  <code className={styles["instruction"]}>./maestro-writer inspect</code>
                </li>
                <li>
                  <strong>按提示准备专用入口</strong>
                  <p>
                    缺少 SSH
                    服务时，请联系管理员。若只缺专用入口，请管理员在本机运行准备程序，核对改动后再确认。
                  </p>
                  <code className={styles["instruction"]}>sudo ./maestro-writer prepare</code>
                </li>
                <li>
                  <strong>确认写作机已就绪</strong>
                  <p>按提示重启写作服务，再由管理员检查状态。确认已就绪后，在另一台电脑发起连接申请。</p>
                  <code className={styles["instruction"]}>sudo ./maestro-writer status</code>
                </li>
                <li>
                  <strong>允许另一台电脑连接</strong>
                  <p>
                    在另一台电脑的安装程序选
                    4，生成连接申请。请管理员在写作机导入申请，核对设备、助手和两边的完整校验码后再允许。
                  </p>
                  <code className={styles["instruction"]}>sudo ./maestro-writer approve</code>
                </li>
                <li>
                  <strong>回到申请电脑测试</strong>
                  <p>
                    导入写作机的答复，核对主机和答复校验码。测试通过后才切换写作机。两次传递都可以用文件。
                  </p>
                </li>
              </ol>
              <p className={styles["muted"]}>添加电脑不会分享作品。不要把登录口令或私钥交给助手。</p>
              <div className={styles["buttons"]}>
                <button
                  type="button"
                  onClick={() => {
                    setSteps(false);
                  }}
                >
                  返回设置
                </button>
              </div>
            </div>
          ) : (
            <div className={styles["stack"]}>
              <section className={styles["stack"]}>
                <h3>已连接的电脑</h3>
                <p>连接后，助手仍需你单独授权。</p>
                <p>
                  要移除电脑，请管理员在 Linux 写作机上打开写作机设置程序，选
                  5「移除电脑」，核对完整设备编号后再确认。此操作会停止这台电脑的所有协作。
                </p>
                <div className={styles["buttons"]}>
                  <button
                    ref={add}
                    className={styles["primary"]}
                    type="button"
                    onClick={() => {
                      setSteps(true);
                    }}
                  >
                    添加电脑
                  </button>
                </div>
              </section>
              <section className={styles["stack"]}>
                <h3>正在分享的作品</h3>
                <p>
                  到对应作品的“外部助手”里查看或收回分享。查找书名的许可可在项目列表的“允许查找书名”里单独收回。
                </p>
              </section>
            </div>
          )}
        </div>
      </dialog>
    </>
  );
}
