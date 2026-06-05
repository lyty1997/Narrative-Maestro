# 已知问题

> 本文件记录项目开发中踩过的坑、根因与规避方式。每次修复 bug 或工具链问题后追加条目。

---

## 2026-05-08 | Windows PowerShell 读取中文 Markdown 出现乱码

**现象**：直接 `Get-Content AGENTS.md` 时中文显示为乱码。

**原因**：PowerShell 默认编码与文件 UTF-8 编码不一致。

**处理**：读取中文 Markdown 时使用 `Get-Content -Encoding UTF8 <path>`。

---

## 2026-05-08 | `rg.exe` 在当前环境拒绝访问

**现象**：执行 `rg --files` 返回“拒绝访问”。

**原因**：当前运行环境对 `rg.exe` 执行有权限限制。

**处理**：使用 PowerShell `Get-ChildItem -Recurse -File` 和 `Select-String` 作为 fallback。

---

## 2026-05-11 | PowerShell 字符串中的 Markdown 围栏反引号会破坏脚本解析

**现象**：PlantUML 脚本中用双引号字符串直接写 Markdown 的三个反引号围栏后，PowerShell 报 `Unexpected token` 或字符串未闭合。

**原因**：PowerShell 的反引号是转义符，Markdown 代码围栏的三个反引号会改变后续字符解析。

**处理**：脚本里的 Markdown 围栏 regex 使用单引号字符串；面向用户的提示文本避免直接在双引号里写三个反引号。

---

## 2026-05-11 | Codex Windows 环境后台启动 Node 预览服务不稳定

**现象**：`Start-Process` 启动 Node 服务时报 `Path/PATH` 环境变量重复；`Start-Job` 访问 ScheduledJobs 目录被拒绝；直接后台启动的 Node 进程可能很快退出。前台运行同一脚本时，Markdown 预览服务可正常监听并响应 HTTP 请求。

**原因**：当前 Codex Windows 沙箱的 PowerShell 后台进程管理受环境变量和权限限制影响，不是预览服务脚本本身的 HTTP 逻辑错误。

**处理**：需要稳定预览时，优先在一个可保持运行的终端中前台执行 `node <skill-dir>/scripts/serve-markdown-preview.mjs <markdown-path> --port 4173`；Codex 侧可用并行请求验证服务响应。若必须后台运行，优先用用户本机终端手动启动。

---

## 2026-05-14 | 本机代理会干扰 localhost HTTP / WebSocket 验证

**现象**：`curl http://127.0.0.1:<port>` 被转到 Privoxy 并返回 502；Playwright 打开 Next dev 页面时，页面可渲染，但 HMR WebSocket 反复报 `ERR_INVALID_HTTP_RESPONSE` 或 Next 提示 dev resource cross-origin blocked。

**原因**：当前环境存在本机代理配置，普通 HTTP 请求需要显式绕过代理；Next dev 还会默认拦截未配置的 dev origin。

**处理**：命令行验证 localhost 时使用 `curl --noproxy '*' ...`。Next dev 在 `next.config.ts` 配置 `allowedDevOrigins: ["127.0.0.1"]` 后，Playwright console 显示 `[HMR] connected`。

---

## 2026-05-19 | Linux Codex 沙箱启动时 bwrap loopback 配置失败

**现象**：在 Linux Codex 环境中执行普通只读命令时，命令尚未进入项目逻辑就失败：`bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`。

**原因**：当前容器 / 命名空间环境不允许 bubblewrap 配置 loopback 地址，属于沙箱网络命名空间初始化失败，不是项目脚本、Node、pnpm 或 rg 本身的问题。

**处理**：按审批机制改用 `sandbox_permissions=require_escalated` 重新执行同一类只读或验证命令；如果只是验证 localhost 服务，仍需结合 `curl --noproxy '*'` 规避本机代理影响。

---

## 2026-06-05 | PostgreSQL 16 把 `system_user` 当保留关键字，作角色名建角色报语法错误

**现象**：migration 里 `CREATE ROLE system_user NOLOGIN;` 报 `syntax error at or near "system_user"`；down.sql 的 `... REVOKE ALL ON TABLES FROM system_user` 同样报错。同结构的 `app_user` 一切正常。

**原因**：SQL:2023 / PostgreSQL 16 新增了 `SYSTEM_USER` 关键字（返回认证身份），且为**保留字**——`SELECT catcode FROM pg_get_keywords() WHERE word='system_user'` 返回 `R`（`app_user` 返回空，非关键字）。词法器把裸标识符 `system_user` 解析成关键字而非角色名。注意：字符串字面量 `'system_user'`（如 `WHERE rolname='system_user'`）不受影响，只有**裸标识符位置**（CREATE / ALTER / GRANT / REVOKE / DROP ROLE）会炸。

**处理**：双角色改名 `system_user` → `system_role`（`app_user` 不撞关键字，保留）。原则：**不和保留字硬刚，直接换非保留名**——比双引号 `"system_user"` 更稳（后者让名字大小写敏感，且每处 SQL 都得记得加引号，漏一处即炸）。

**预防**：给 DB 对象（角色 / 表 / 列 / 类型）起名前，对照目标 PG 版本的保留字表，或直接 `pg_get_keywords()` 自查候选标识符；`user` / `session_user` / `current_user` / `system_user` 这类「看着像普通名词」的反而最危险。
