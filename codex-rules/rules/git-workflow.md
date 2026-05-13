# Git 工作流

> 版本：v1.0 | 日期：2026-05-08 | 状态：已确认（用户决议落地）

---

## 1. 分支

- `main`：稳定发布分支，不直接提交。
- `dev`：开发主干。
- 人工长期功能分支：`feature/s{N}-{描述}`、`bugfix/{描述}`、`release/{版本}`。
- Codex 临时工作分支默认使用 `codex/{任务描述}`，除非用户指定其他命名。

---

## 2. 提交格式

```text
<type>(<scope>): <中文主题>
```

`type` 取值：

- `feat`
- `fix`
- `docs`
- `style`
- `refactor`
- `test`
- `chore`

常用 `scope`：

- `api`
- `web`
- `shared`
- `agents`
- `data`
- `llm`
- `docs`
- `infra`

示例：

```text
docs(engineering): 增加 Codex 编码工作流
```

提交信息不得包含 AI 署名、模型名称或无关协作者 footer。

---

## 3. 提交前

- 运行与改动相关的类型检查、lint、测试。
- 确认没有密钥、token、密码、真实用户内容进入提交。
- 文档变更确认链接和路径有效。
- 代码变更确认对应 spec / progress 已同步。

---

## 4. Patch 粒度

- 每个可验收 feature 尽量独立提交，便于回滚。
- 大任务拆成文档、基础设施、后端、前端、测试等小提交。
- 不把纯格式化和行为改动混在同一提交里。
