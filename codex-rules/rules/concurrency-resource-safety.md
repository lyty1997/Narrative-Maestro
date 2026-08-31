<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：规定《并发与资源生命周期》涉及的工程纪律、执行边界与验证要求。
-->

# 并发与资源生命周期

> 适用于后台任务、timer、listener、stream、连接、worker、子进程、文件句柄及 socket。

## 生命周期不变量

每项资源都要明确：**谁创建、谁持有、正常 / 失败 / 取消时谁关闭、测试如何确认已关闭**。取消后要等待收敛，不能只发信号。

## 运行时规则

- Node：禁止裸 fire-and-forget；后台任务进追踪容器。可取消调用链传递 `AbortSignal`；timer / listener 在 shutdown 或 teardown 清理。
- Stream / SSE / WebSocket：处理 `error`、`close`、客户端断开；订阅与退订幂等。
- async generator 会停在 `yield` 且可能永不恢复；外部 abort 的 `cancel → await settle → release` 不得只放在 generator `finally`，须由 abort 可达的幂等 owner 自主收敛，并以 consumer 不再 `next()` / `return()` 的反例验收。
- 增量 parser 对未完成 line / frame / item 同时设置长度与数量硬上限，采用游标或分段队列单遍处理已接收前缀；测试覆盖 exact / `+1` 边界，禁止先无界聚合再交给 schema。
- stream reducer / preview 等 append-only accumulator 必须使用结构共享的持久分段或有界 batching；单个 delta 不得复制或物化完整
  历史前缀。纯 reducer 禁止用共享数组 `push` 伪装 O(1)；以旧快照不变、tail 结构共享与协议上限长流反例验收。
- DB / HTTP / Valkey / Gitea client：持有连接即暴露 `close()` / `dispose()`；关闭顺序为停止接单 → cancel/abort → await settle → 释放连接。
- 共享状态：用队列、锁或单线程 actor；不得依赖事件循环“碰巧串行”。
- 子进程：`spawn(command, args, { shell: false })`；持续消费 pipe、检查退出码；记录 pid，先温和终止，超时后强杀。
- React：异步 effect 有 cleanup，参数变化 / 卸载 abort 旧请求；乐观更新失败必须回滚并显示错误。
- Shell：`trap cleanup EXIT INT TERM`；cleanup 可重入且只清理由本脚本启动的 pid，禁用宽泛 `pkill`。
