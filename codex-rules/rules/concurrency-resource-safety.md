# 并发与资源回收规范

> 版本：v1.0 | 日期：2026-05-08 | 状态：已确认（用户决议落地）
>
> 适用范围：Node.js / TypeScript 服务、Next.js 客户端异步流程、Python 工具脚本和 shell 启动脚本。

---

## 1. 总原则

凡是能脱离主控制流持续占用资源的对象，都必须有明确生命周期归属：

- Promise / background job
- interval / timeout
- event listener
- stream / SSE / WebSocket
- DB / HTTP client
- child process
- worker thread
- 文件句柄 / socket

创建处必须能追踪，关闭处必须能释放。

---

## 2. Node.js / TypeScript

- 禁止裸 fire-and-forget；后台任务必须通过 `BackgroundTaskManager` 或同等追踪容器登记。
- `AbortController` 是可取消异步操作的默认机制；调用链要传递 `AbortSignal`。
- `setInterval` / `setTimeout` 必须在 shutdown、React cleanup 或测试 teardown 中清理。
- Stream 必须监听 `error`、`close`，并处理客户端断开。
- HTTP client、DB pool、Redis/Valkey client、Gitea client 若持有连接，必须暴露 `close()` / `dispose()`。
- worker / queue shutdown 顺序：停止接新任务 → cancel/abort 运行中任务 → await settle → 释放连接。

---

## 3. 子进程

- Node 子进程使用 `spawn(command, args, { shell: false })`，禁止拼接 shell 字符串。
- 长生命周期子进程必须记录 pid，并在 shutdown 时先温和终止，再超时强杀。
- `stdout` / `stderr` 使用 pipe 时必须持续消费，避免缓冲区写满导致死锁。
- 子进程退出码必须检查；非零退出不能静默忽略。

---

## 4. React / Next.js

- Client component 的异步 effect 必须有 cleanup。
- 页面跳转、组件卸载、请求参数变化时，要 abort 旧请求。
- WebSocket / SSE subscribe 和 unsubscribe 必须幂等。
- 乐观更新失败必须回滚，且用户能看到错误状态。

---

## 5. Shell 脚本

- 启动多个服务的脚本必须设置 `trap cleanup EXIT INT TERM`。
- cleanup 必须有重入保护。
- SIGTERM 后必须有超时和强制终止 fallback。
- 只清理本脚本启动的子进程，不用宽泛 `pkill`。

---

## 6. PR 自检清单

- [ ] 所有后台任务都有追踪容器或 await 路径。
- [ ] 所有 cancel / abort 后都有等待或状态确认。
- [ ] 所有 stream / SSE 都监听错误和断开。
- [ ] 所有 interval / listener 都能清理。
- [ ] 所有 DB / HTTP / Valkey client 都能关闭。
- [ ] 子进程 pipe 被消费，退出码被检查。
