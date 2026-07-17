<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：规定《Python 工具脚本规则》涉及的工程纪律、执行边界与验证要求。
-->

# Python 工具脚本规则

> Python 仅用于本地工具、数据处理、文档渲染与迁移辅助；业务主栈仍是 TypeScript。

- 函数签名完整标注类型；禁止无说明 `Any`；外部输入用 pydantic；复杂脚本通过 `mypy --strict`。
- 入口为 `main() -> int`；可复用逻辑拆成可测试函数并用 pytest 覆盖核心与失败路径。
- 文件、网络、DB 用 `with` / `async with`，临时文件用 `tempfile`；日志不含密钥 / 隐私，SQL 参数化，禁用 `eval` / `exec`。
- 子进程传参数列表且 `shell=False`；长任务响应 Ctrl+C 并清理。异步函数不跑阻塞 IO；`create_task` 保存引用并在 shutdown 时 cancel + await。
- 线程共享状态用 Lock / Queue 或不可变消息；涉及长生命周期资源再加载 [`concurrency-resource-safety.md`](concurrency-resource-safety.md)。
