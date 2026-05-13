# Python 工具脚本规范

> 版本：v1.0 | 日期：2026-05-08 | 状态：已确认（用户决议落地）
>
> 本项目主技术栈是 TypeScript。Python 仅用于本地工具、数据处理、文档渲染或一次性迁移辅助脚本。

---

## 1. 类型与校验

- 所有函数签名必须写参数和返回类型。
- 禁止无说明的 `Any`。
- 外部输入使用 pydantic 校验。
- 复杂脚本应通过 `mypy --strict`。
- 脚本入口使用 `main() -> int`，并在 `if __name__ == "__main__"` 中退出。

---

## 2. 资源安全

- 文件、网络会话、数据库连接必须使用 `with` / `async with`。
- 临时文件使用 `tempfile`。
- 子进程使用参数列表，禁止 `shell=True`。
- 长任务支持 Ctrl+C 后清理临时文件和子进程。

---

## 3. 并发与异步

- async 函数中禁止直接调用阻塞 IO；用原生 async 库或 `asyncio.to_thread()`。
- `asyncio.create_task()` 必须保存引用并在 shutdown 时 cancel + await。
- 多线程共享状态必须用 Lock、Queue 或不可变数据传递。

---

## 4. 安全与测试

- 禁止 `eval()` / `exec()`。
- SQL 必须参数化。
- 日志禁止输出密钥、token、密码。
- 脚本逻辑有复用价值时，放入可测试函数并用 `pytest` 覆盖核心路径。
