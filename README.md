<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：介绍 Narrative Maestro 的产品定位、当前能力和本地开发入口。
-->

# Narrative Maestro

Narrative Maestro 是一个面向长篇作品的 AI 辅助创作项目。它希望帮助作者从灵感出发，逐步组织故事大纲和章节细纲，再借助不同角色的创作与审核能力推进作品。作者始终保留对故事方向和阶段推进的决定权。

项目仍在开发中。当前版本适合体验创作工作台和验证基础流程，尚不能作为完整的 AI 写作产品使用。

## 当前可以体验什么

| 模块     | 当前状态                                                                       |
| -------- | ------------------------------------------------------------------------------ |
| 项目     | 使用本地开发账号登录，创建和浏览创作项目。                                     |
| 灵感构思 | 与 Director 对话，完成一组对话后由作者确认进入大纲阶段。当前使用固定模拟回复。 |
| 大纲规划 | 创建层级节点、编辑内容和顺序，并删除叶子节点。                                 |
| 创作规则 | 按章节维护细纲、写作约束和钩子设计，支持筛选与编辑。                           |
| 章节创作 | 网页入口目前是占位页面，正文生成、编辑和审核尚未接入界面。                     |

**模型接入现状：**当前应用装配使用 Mock provider；即使配置模型 API key，也不会在当前应用中发起真实模型调用。项目后端已有章节和审核相关服务，但不代表网页端已提供完整操作流程。

项目的设计目标和后续范围见 [Phase 1 范围](docs/phase1-scope.md) 与 [系统架构](docs/architecture.md)。设计文档中的规划不等同于当前已交付功能。

## 本地试用

推荐先阅读 [本地试用手册](docs/user-guide.md)：其中包含登录、创建示例项目、灵感对话、大纲和规则的逐步操作及故障处理。

准备环境：Node.js 22（建议使用 22.22.2 或以上的 22.x，以满足开发测试依赖的版本要求）、pnpm 10.30.2、Docker 和 Docker Compose。以下命令用于 **Linux 或 macOS 上的本地开发环境**。

开发启动器和迁移脚本需要 Bash 4 或更新版本。macOS 自带 Bash 3.2。使用 Homebrew 时，执行 `brew install bash`，再执行 `export PATH="$(brew --prefix bash)/bin:$PATH"`。在运行 pnpm 的终端用 `bash --version` 核对版本。

> **升级已有库前，先停写并备份。** 核对目标，停止旧版 API 和所有写入该库的后台任务，等待进程退出。保持 PostgreSQL 运行，完成备份，全部迁移和检查通过后再启动新版应用。下列命令会初始化 Gitea、升级数据库并调整角色密码。开发 Compose 使用固定容器名和数据卷，复制仓库也会访问这些数据。[本地试用手册](docs/user-guide.md#1-启动前准备)

1. 获取代码并安装依赖：

   ```bash
   git clone https://github.com/lyty1997/Narrative-Maestro.git && cd Narrative-Maestro &&
   pnpm install --frozen-lockfile
   ```

   如果已经有本地仓库，从仓库根目录执行安装命令即可。

2. 仅在 `.env` 不存在时从示例创建，已有文件不要覆盖：

   ```bash
   . ./scripts/lib/env-file.sh && ensure_private_env_file .env .env.example
   ```

   首次配置时，用编辑器在 `.env` 中设置本地开发登录，邮箱和密码自行替换；修改已有行或取消对应行的注释，避免重复：

   ```dotenv
   NODE_ENV=development
   AUTH_DEV_CREDENTIALS_ENABLED=true
   DEV_AUTH_EMAIL=trial@example.test
   DEV_AUTH_PASSWORD=choose_a_local_password
   ```

   `.env` 包含密码和令牌，不要提交或分享。开发登录仅供可信的本机环境使用。

3. 首次初始化或已进入停写维护窗口的升级，依次运行以下命令。

   ```bash
   pnpm dev:services &&
   pnpm dev:wait &&
   pnpm db:migrate &&
   pnpm db:roles &&
   pnpm db:check
   ```

   首次启动会初始化 Gitea，并在需要时将生成的令牌写入 `.env`。迁移失败时请保留错误并停止，不要清空数据卷或随意回退。

4. 在同一仓库根目录加载可信的本机配置并启动网页与 API：

   ```bash
   (
     . ./scripts/lib/env-file.sh || exit 1
     set -a
     source_private_env_file ./.env || exit 1
     set +a
     pnpm dev
   )
   ```

   网页和开发 API 默认都只监听 `127.0.0.1`。打开 <http://127.0.0.1:3000>，使用 `.env` 里的开发邮箱和密码登录。默认 API 端口为 `3002`；如更改 API 端口，还需相应配置 `WEB_API_PROXY_TARGET`。按 `Ctrl+C` 停止网页和 API；Docker 数据服务和数据卷会保留。

## 技术与目录

项目使用 TypeScript 和 pnpm workspace，主要组件如下：

| 路径                                 | 职责                               |
| ------------------------------------ | ---------------------------------- |
| [`apps/web`](apps/web)               | Next.js / React 创作工作台。       |
| [`apps/api`](apps/api)               | Hono API、认证和应用装配。         |
| [`packages/core`](packages/core)     | 业务服务、数据访问和数据库迁移。   |
| [`packages/llm`](packages/llm)       | 模型调用网关及 provider 相关实现。 |
| [`packages/shared`](packages/shared) | 前后端共享的类型和数据校验。       |
| [`deploy`](deploy)                   | 本地及部署用容器配置。             |
| [`tests`](tests)                     | 单元、集成和网页相关测试。         |
| [`docs`](docs/README.md)             | 产品设计、接口契约和运维文档。     |

本地依赖包括 PostgreSQL（含 Apache AGE）、Valkey、Gitea 和 MailDev。PostgreSQL 保存业务数据，Gitea 承载项目的版本仓库。

## 开发与验证

从仓库根目录运行：

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm check:docs
```

`pnpm verify` 会依次执行文档、文件内容、格式、类型、lint 和默认测试检查。默认测试不包含真实 PostgreSQL 和 Valkey 专项测试；本地可分别运行 `pnpm test:db`、`pnpm test:valkey`、`pnpm test:migrations` 和 `pnpm test:runtime`。数据库和运行时测试在原有本机服务内创建并回收专属测试资源，不使用原有业务库或共享角色；测试账号需要创建数据库和角色的权限。本机测试会映射迁移副本中的角色名，原始迁移的验证仍由 CI 配置负责。边界和异常清理见[本机统一服务与测试数据边界](docs/cross-cutting/deployment-and-operations.md#本机统一服务与测试数据边界)。

### 单章浏览器验收

本机服务就绪后运行 `pnpm test:e2e:chapters`。需要上面的测试权限、可用的 Gitea 测试管理员、Valkey 和 Chrome。默认使用本机 Chrome，可用 `CHAPTERS_E2E_CHROME` 指定兼容的可执行文件。检查程序自行启动临时 Web 和 API，使用本轮独立的开发账号与模拟模型。它通过 API 准备项目、章节和规则，随后从真实章节列表进入工作台。

在 1440px 和 390px 下分别运行首次生成与通过、小改后原文重送、双页交接并通过正式版保留工作稿。脚本同时核对请求、PostgreSQL 记录和 Gitea 提交。终端打印本轮临时目录，每个场景保留截图与计数 JSON，测试数据随监督进程回收。此项须单独运行，`pnpm verify` 和 `pnpm test:runtime` 不包含它。

## 文档与反馈

- [本地试用手册](docs/user-guide.md)：从启动到体验创作工作台。
- [文档导航](docs/README.md)：产品、前后端、数据和运维文档入口。
- [API 契约](docs/backend/api/m1-api-contract.md)：接口和数据结构。
- [实施路线图](docs/implementation-plan.md)：里程碑和任务规划。
- [提交问题](https://github.com/lyty1997/Narrative-Maestro/issues)：反馈缺陷或提出建议；请勿公开密码、令牌或私密作品内容。

## 许可证

仓库目前未提供许可证文件；有关使用和分发，请联系项目维护者。
