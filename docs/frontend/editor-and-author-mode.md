<!--
作者：lyty1997（Vincent-lu）
GitHub：https://github.com/lyty1997
文件摘要：定义《章节作者编辑模式（A1-A6）》的设计内容、约束与维护边界。
-->

# 章节作者编辑模式（A1-A6）

> 前端模块 | 真相源 | 与 `../architecture.md §10.8.3` 顶层指针 + `../cross-cutting/concurrency-w-plus.md` 多 tab 冲突 UI 联动
>
> 本文档承载 Phase 1 章节正文编辑器（TipTap）+ 三层草稿保护（L1 localStorage + L2 服务端 draft_content_temp + L3 git commit）+ A1-A6 决议（编辑入口 / 编辑器选型 / 草稿横幅 / 实时指示器 / 三按钮工具栏 / 多 tab 冲突弹窗 / 状态机过渡）。

---

## 章节正文编辑与版本管理

本页 D1–D8 指 M1.C.07 决议。审核决定的正文与报告要求见[前端契约 §10.6](m1-frontend-contract.md)，
独占权与交接见[W+](../cross-cutting/concurrency-w-plus.md)。本页的“发布”指保存为项目内正式版本。

### 正文、大纲和分章细纲的历史（M1 产品验收）

[历史与恢复 #351](https://github.com/lyty1997/Narrative-Maestro/issues/351) 覆盖三类可独立编辑的材料，沿用正文工作稿保护，不改变已交付的 #162 验收。大纲和细纲的历史存储、快照粒度、恢复接口与并发条件须单独确认。

- 当前编辑可撤销、重做。重开后仍可浏览当前稿和历史版本、预览原文、对比并恢复所选版本。恢复保留之后的历史。若别处已经保存新稿，先保住两份文字并提示作者。恢复内容不自动继承旧批准。
- 大纲从“第 8 章归还钥匙”改到“第 10 章”时，第 8 章的旧细纲仍可查。让作者看到细纲依据和新变化，自选沿用或修改。切换历史预览不改变当前安排，不能悄悄使用过时细纲。
- 大纲或细纲改动由作者定下来后，保留准确内容、确认版本、受影响范围和待整理记录。M1 不显示图谱已更新。[M2 补跑与重跑](../backend/agents/graphbuilder-spec.md)不得由逐字编辑、自动暂存或浏览历史触发。
- 发现剧情问题时给出能直接操作的入口，例如“回到大纲改一改”“改本章安排”“回来继续写”。不用额外解锁。作者可以改稿，正式前情仍按[已批准版本](../phase1-scope.md)判断。
- 写作进程中断或自动审核最终失败时，保留原文、失败和用量证据，能够找回已存文字继续手改。检查未完成不显示已通过。费用未知不自动重发，故障解除后由作者选择再生成或再检查。最终恢复由 [#354](https://github.com/lyty1997/Narrative-Maestro/issues/354) 验收，既有只读失败提示不能替代自助恢复。

### 从空白起稿（交互方向已确认，接口待确认）

本节是下文 M1 作者编辑入口的拟增量，见[对话与手写](director-and-author.md)和[接口 §10.1](../backend/api/m1-api-contract.md)。
新建作品后可直接写，创建前允许改默认章名。先检查同章是否存在，已存在则继续原章。创建结果不明沿用原键核对。
作者无须找齐卷、安排或大纲，系统使用当前卷或默认卷。正文输入只在章节身份已确定且取得同章独占权后开放。

- 对尚无正式版的 BACKLOG，读章节元数据和专用草稿。没有正式引用就不发 `include_content=true`。
  有已授权工作副本先核实来源并恢复。确认两处均无稿才呈现空白。丢弃只清工作稿，保留章节。
- 保存、离开、回到编辑器遵守下文三层保护。作者可不调任何模型持续写作。委托 Director 时可按当前作品、整章或选段取材，无须手工复制。
  委托结果另行预览。采纳前复核锁、登录、章节、草稿、编辑代次与选区。整章导入、插入或替换都能撤销，不把对话视为已保存稿件。
- 送审前对照本章安排，允许手填或编辑后确认。明确“保存首版并送审”才强制同步最新工作稿并提交。
  送审不成功仍保留可核对的稿件。审阅、通过、手改与回退仍走既有流程。
- 其他设备先启动生成或提交首版时，旧编辑器停写并保留本地文字。原有直接写正式版本的生成端也须在同一章节锁下拒绝覆盖已同步工作稿。委托另拟候选不改变工作稿。
  正式生成的启动写入要在同一次状态更新中核验无草稿，或持章节行锁重读到更新完成。先读一次不能保护此后才保存的首稿，
  因为草稿保存只推进草稿版本。作者首版送审使用专属前置条件，禁止通过通用迁移表把同一状态放开给回退等命令。
  生成失败、审核未完成或已被退回均不等于新建空白章，不从首稿入口绕过这些状态。

### 一份工作稿和一份本地发布备份（M1.C.07 D2、D5）

正式版 A 与未发布草稿 B 可以共存。作者可以通过 A，再继续编辑 B。同一章只维护一份工作稿，不支持保留 B 的同时
从 A 另开草稿 C。本地未同步修改、云端草稿和冲突时冻结的快照可能不同，须保留各自来源。

| 层 | 写入时机 | 保留规则 |
|---|---|---|
| L1 浏览器本地 | 修改后最迟 5 秒尝试备份，同步状态变化时更新 | 工作副本与最近一次确认发布的备份分开，开始下一轮编辑或丢弃工作稿都不删除发布备份 |
| L2 服务端 | 静默 5 秒或连续编辑满 60 秒同步 | 每章一份正文及其原始章节版本。审核决定和回退完整保留，发布或显式丢弃成功才清理 |
| L3 正式版本 | 作者确认保存版本，服务端使用已同步的精确 L2 | 正文变化时创建前向提交，已登记的同正文可复用。历史版本由 Git 保存 |

按租户、用户、项目、章节分区。工作稿使用 `pending_save / sync_failed / synced_to_l2`，发布备份使用 `committed_to_git`。
两个位置各有记录代次。每次变更在同章锁内复读并比对预期记录，迟到回调不能修改新副本。写失败保留旧值并提示哪一层未保存。
本地记录结构见[事件与恢复 §8.4](../backend/data/eventstore-spec.md)。

仅在发布或原请求重放成功且重读核实本次版本、清理结果和对应工作副本后，用该副本替换上一份发布备份。
若本次 L1 未能写入或重读时已有新工作稿，保留原备份和工作稿，提示本地备份未更新，不回滚服务器已确认的发布。
备份从首次确认起保留 7 天，期间再次成功发布只留最近一份，重复响应不延长保留期。进入项目时只扫描本人获授权范围，
取得同章锁并复读后才清理超过 7 天的备份。锁忙则跳过。工作稿、损坏、归属不明或待本人确认的记录不按年龄清理。
备份不自动恢复为工作稿，用户导出的文件不参与清理。

**Writer 流式生成的写盘时机**（与 L3 同源但路径不同）：M1 流式期间由 Gateway 在内存聚合正文并实时推送，正文 chunk 不写 EventStore；客户端断开后服务端仍继续生成，刷新时读取最终章节状态。完整输出先通过 L3 内容扫描，DRAFTING.done 时才由系统自动 commit 一次到 git，更新 git_ref + revision，commit message `[writer] draft: <subject>`（详细规约见 ../cross-cutting/git-governance.md §2）。后续作者在 USER_REVIEW / APPROVED 状态下的手动编辑走 L1+L2+L3 三层；commit message `[author] edit: <subject>`。两类 commit 在版本列表中通过 source 前缀可视化区分。chunk 持久化与按 sequence 续传留 Phase 2。

### 启动恢复与显式处理（P1-2 至 P1-4、D2）

1. 用 `auth/me` 核实身份和登录代次，验证项目、章节权限。仅 `USER_REVIEW / APPROVED` 可进入作者编辑。
   取得同章独占 Web Lock 后才可写。其余页面可读、比较，不能经快捷键、侧栏或旧回调写入。原页释放后显式接手并重读。
2. 读取带正文的 Chapter 和专用 Draft，核对同章、版本和有稿标志。主 revision 相等但元数据已见草稿 5、正文响应仍为草稿 4 时，
   暂停写入并重读。有限次重读仍不一致则提示重试，禁止拼接不同快照。
3. 只要有 L2 就核对保存时的章节 revision 和 Git 引用，即使没有 L1 也执行。已知 revision 配合法 `null` 引用与历史未知分开处理。
   空字符串是有稿。L1 以 `(chapter_revision, base_git_ref, draft_revision)` 记录编辑所依据的 L3 和 L2。时间只用于展示、排障和清理。
4. 重新登录后，原账号须先明确允许检查本地副本，再裁决版本。拒绝或稍后均保留原稿，禁止自动载入、覆盖、清理或回写。
   换账号、跨租户、撤权或归属不明时不得向当前用户展示、复制、导出或删除旧内容。

下表仅适用于身份、访问权限、本人授权和编辑权均已核实的页面。任一前提失效立即停写。

| 输入 | 编辑器行为 |
|---|---|
| L2 来源未知或与当前章节不同 | 优先保留 L2、当前 L3 和所有已授权的本地修改，暂停自动保存和发布 |
| 没有工作副本，仅有发布备份或无 L1 | 有有效 L2 时加载 L2，否则读 L3 |
| `pending_save / sync_failed` 且三项一致 | 恢复本地未同步正文，它可以与原 L2 不同 |
| `synced_to_l2` 且三项一致、与 L2 字节一致 | 使用 L2 初始化 |
| 任一版本不符、本地超前、声称已同步但异文或 L2 缺失 | 冻结各方，等待本人处理 |
| 损坏 JSON、未知格式、归属不明或历史无账号键 | 保留原字节，不推断归属、不自动迁移。仅在归属和权限可证明时提供受限导出或明确处置 |

冲突面板标明实际存在的本地稿、服务端稿和正式版。没有 L1 时也能对比旧 L2 与新 L3。

- **基于当前版本继续编辑**。作者选定正文并确认刚看到的三项版本，只向同步控制器交付一次明确写入意图。
  成功后才更新本地基线。再次竞争、失锁、取消或结果未知时保留原始依据。禁止把确认带入普通自动保存。
- **接受服务端**。仅处理本人明确放弃且版本匹配的本地工作稿。若 L2 自身与 L3 冲突，此操作不选中旧稿，也不清空 L2。
  丢弃云端草稿须单独确认。
- **稍后处理**。保留各方，可查看和复制，零写入。重新登录后允许查看本地稿与授权采用新基线须分开确认。

例如草稿 B 来自 `(7,A)`，通过 A 后章节变成 `(8,A)`。决定不改变 B、其草稿版本或来源。重进编辑时提示
“正文未变，章节状态已更新”，作者确认后才基于 `(8,A)` 继续保存 B。确认期间若另一设备已改稿，仍须重新比较。

### 同步、身份切换与退出

**checkpoint 顺序与失败边界**：onChange 先只标记内存 dirty；节流任务最迟 5s 尝试写 L1，然后才调度对应 L2 PATCH。
L1 quota / 序列化 / storage 写入失败必须保留旧记录并显示“本地备份失败”，但在线时仍继续尝试 L2，不能因一层失效主动
阻断另一层；即使 L2 成功，也不得显示无条件绿色“全部已保护”。beforeunload 的 L1/L2 flush 都只是 best effort，关闭页面
不能被描述成强交付保证。

同一 chapter/editor session 最多一个 L2 PATCH in-flight；在途期间的新 dirty 内容必须 coalesce，等成功响应返回的新
`draft_revision` 成为下一次请求基线后再写。旧响应、重复 timer 或卸载后的 callback 不得回退 revision、把较新正文标成
synced，或在 conflict/unknown 状态继续自动 PATCH。controller 关闭按 stop-admit → 清 timer/listener → 收敛在途结果执行；
beforeunload 仍只是 best effort，不把异步请求完成包装成保证。

普通保存、强制同步及离开前写入都须核验身份、编辑权、正文代次和三项版本。结果未知先重读，未核实前暂停写入。
正常交接先停止新写入、清理计时器、保全最新副本并处理在途结果，再释放锁。浏览器恢复旧页面时不得复活先前的写入资格。

- 主动退出账号前，先检查本页最新修改是否有可恢复的精确副本。若备份仍失败，允许取消、重试、导出后本人确认退出或明确放弃
  未保全部分。点击下载、请求已发出或上次保存成功均不能证明最新修改已保存。此时不删除旧副本。
- 会话过期、另页退出或认证切换已经开始时，立即遮罩并停写。仅原持有者可对原账号最后尝试一次同步本地备份。
  失败仍清理敏感内存，保留旧副本并提示风险。禁止切换身份后补发请求。详见[认证切换](m1-frontend-contract.md)。
  本地明文分区只约束应用访问，不提供设备级保密。

**本章创作意图侧栏**：作者在不离开编辑器的情况下读取当前章节绑定 Rule，并编辑
`hook_design.author_intents`。M1 支持悬念、伏笔埋设/强化/回收、情节调整与角色变化；每条有稳定 UUID、简述，可选关联 Outline
和预计回收章节，完整 schema 见 `../backend/services/auto-review-spec.md §3`。保存走现有 Rule PATCH + revision，只有服务端成功
后才显示“意图已更新”；409 使用 Outline/Rule reload-only，不把未落库意图冒充审核基线。

编辑器记录打开时看到的 Rule revision，并在 publish 前 refetch。若 current Rule revision 已不同于 latest review report 的
`reviewed_rule_revision`，`[保存后重新提交审核]` 被强制开启且不可关闭；后端同样以 `review.intent_requires_review` 防绕过。
true 请求携 `review_rule_id + review_rule_revision`，自动审核 request 冻结完整 Rule/intent snapshot。作者意图不是 Reviewer
豁免：它只证明变化是有意的，仍须接受世界规则、人物动机、因果与执行质量检查。

publish / revert / AuthorIntent UI 必须消费同一纯前端 policy：只有 current Rule ID/revision 与 latest report reviewed basis
精确一致时才允许 `submit_for_review=false`；legacy NULL、缺失、unknown 或 revision 改变一律强制重审。publish 在可选状态默认
off，revert 默认 on；启发式只能建议 on，不能降级 forced。conditional request fields 也由同一 policy 生成，三个 feature
不得各自复制 comparator/default matrix。

### 正文保真、对比与长度（D4、D6、D7）

- **原文保真**。保留载入的原始 Markdown。打开、聚焦、切换视图、撤销回原始内容及无改动重送不得以富文本重新序列化的结果替换原文。
  验收逐字节比较 CRLF、末尾换行、列表标记、代码块和 Unicode。实际编辑后允许对支持的语法规范化，重复转换须稳定且语义不丢失。
  未支持结构先检查再解析，保留原文并仅开放源码编辑。移除全部未支持结构后由作者显式切回富文本。
- **逐行差异**。默认从已核验的正式版 A 对比所选工作稿 B。标明方向、版本和草稿来源，前端按原文逐行高亮新增、删除和修改，
  同时提供文字或符号标记。空白、行尾和空串均可区分。复用 #215 的只读展示和逐行比较能力，#214 提供已授权快照，
  #211 通过传入的对比能力展示冲突。不得将草稿上传到版本对比接口、伪造 SHA、进入不可变版本缓存或自动合并。
  输入换代时丢弃旧结果。计算受限时明确提示不完整并保留原文。两个历史 SHA 继续使用服务端 diff。
- **长度边界**。沿用共享草稿校验的 Unicode 码点数。500,000 可编辑，500,001 至读取上限 1,000,000
  只读并说明原因，保留查看、复制和对比。不得通过源码、粘贴、恢复、强制同步或无改动重送截断上传、绕过限制。
  单个非 BMP 字符计一个码点，不能直接用 JS `string.length`。组合字符按实际码点数计，禁止为满足上限自动归一化原文。
  对编辑中会越界的输入明确提示并保留此前内容。已有超限原文或草稿须完整保留。正文只读不妨碍对已完整加载的正式版作合法审核决定。

### 保存、丢弃与版本恢复

**L2 正常读取**：编辑器打开先 `GET /api/v1/chapters/{id}/draft`，读取完整正文、草稿版本、会话、服务端时间和原始依据；
`ChapterResource.has_unpublished_draft` 只用于列表/横幅摘要，409 current 只用于冲突，不得被当作正常读接口。无草稿固定返回
正文、会话、时间及原始依据均为 null；空字符串仍是存在的草稿。GET 对任何 visible active chapter 可读，避免状态并发变化后草稿失联，
但编辑入口与写命令仍只允许 USER_REVIEW / APPROVED。server timestamp 只用于横幅“最后修改于”提示，不参与上面的恢复裁决。

**明确采用（#329）**。有稿但 `draft_base_chapter_revision=null` 表示原始依据未知。正整数配 `draft_base_git_ref=null`
仍是已知版本。比较后作者明确选定正文，才在单次 PATCH 携带 `adopt_current_base: true` 及当时所见三项版本。
409 后重读 Chapter 与 Draft 并重新确认。该标记不进入定时保存、强制同步、发布或旧请求重放，详见[API §7.5](../backend/api/m1-api-contract.md)。

**用户主动丢弃**：二次确认后调用 `POST /api/v1/chapters/{id}/draft/discard`，body 只带当前
`draft_revision`，并冻结 `chapter.draft.discard:<uuidv7>`。服务端成功或 same-key replay 且确认
`has_unpublished_draft=false` 后，重读并核对本次清理后的草稿版本和空基线，仅删除精确匹配的工作副本。保留最近发布备份；409/422/5xx/未知结果保留 L1。客户端不提交旧 `draft_session_id`，它只由服务端
写入 `chapter.draft_discarded` 审计。真实清理把正文、会话、时间及原始依据全置 null 并推进 draft_revision；匹配 revision 的无草稿
请求是无事件 no-op，stale revision 始终 409。

**主动保存版本**。作者确认后先尝试最新 L1，再经同一控制器完成 L2 PATCH。L1 失败提示降级，在线 L2 仍可继续。
只有收到这份正文对应的最新 `draft_revision` 并复核身份、编辑权和版本后，才冻结 `chapter.publish` 键、章节与草稿版本、
基准 Git 引用、备注和重审字段。L2 冲突、失败或结果未知时零 publish。发布结果未知时仅以同键和原请求对账。
成功或成功重放后重读章节正文、草稿、版本与审核状态，按 D5 更新精确副本。已被其他操作推进时不得覆盖或清理后来的修改。

**无改动重送**。`USER_REVIEW` 下关闭重审并发布新版本会使旧报告失效，确认前须提示。作者仍可进入编辑器明确选择重审。
打开或取消弹窗不产生写入。即使没有新输入且无 L2，也须在确认后用原文字节执行上述完整同步流程。已登记的同一版本只产生一次
`chapter.review_resubmitted` 及关联的 `review.auto_requested`，不新增提交、版本行或 `chapter.published`。
未决草稿、未知基线或超限只读时不得绕过保护。新报告到达后须重新显式决定。

**离开编辑器路径**：

| 用户行为 | 系统行为 |
|---|---|
| 主动点"保存版本" | 确认后同步并发布，已登记同正文可复用 |
| 主动点"丢弃改动" | 二次确认 → 服务端幂等 discard；成功且重读核实后才清对应工作副本，回到 git_ref |
| 关 tab（beforeunload） | best-effort flush L1 / PATCH L2；不承诺浏览器一定等待完成 |
| 浏览器崩溃 | 只能恢复到最近成功写入的副本。5 秒是尝试间隔，存储失败时可能丢失更多未保存输入 |
| 切设备 | 仅能读取服务端已确认的 L2，继续编辑前核实原始依据 |
| 离开编辑器但页面不关 | 选择保存版本、保留草稿、丢弃或取消导航。保留时先核实最新副本。冲突或结果未知时不默认离开 |

**版本历史 API 薄封装**（git 自带）：
- `GET /chapters/{id}/versions` → cursor 分页返回 `ChapterVersionResource[]`；任意可读章节状态可查看
- `GET /chapters/{id}/versions/{sha}` → 返回该 immutable SHA 的完整 markdown
- `GET /chapters/{id}/diff?base=&head=` → 返回 unified diff；`diff_truncated=true` 时必须明确提示不完整
- `POST /chapters/{id}/revert` → 版本变化时创建前向提交，已登记的同正文可复用原 SHA。保留历史及全部草稿事实。

仅 `USER_REVIEW / APPROVED` 可发起回退。取得同章写入资格，确认目标 SHA、备注、当前 revision 和草稿保留提示。
重审默认开启，沿用共享策略。关闭时须提示换版会使旧报告失效。一次确认冻结 `chapter.revert:<uuidv7>` 和完整请求，
未知结果只重放同一请求。成功后重读可变资源，按实际 SHA 选择内容与差异。依据仍匹配时不制造冲突，变化或未知时由作者处理。
版本竞争沿用 `chapter.revision_conflict`，`content_safety.revert_blocked` 不改变正文或草稿。

**EventStore 事件**（手动编辑 + 发布的审计链）：
- `chapter.draft_autosaved`（设计保留；#19 已确认 M1 首个 save 纵切暂不写，后续独立补；正文永不进事件）
- `chapter.published`（新建作者发布版本）
- `chapter.review_resubmitted`（复用已登记版本时显式重审）
- `chapter.reverted`（以新前向 commit 恢复旧版本，不是 git checkout/reset）
- `chapter.draft_discarded`（用户主动放弃真实 L2 草稿；无草稿 no-op 不写）

**作者编辑模式 UI 规约**：

| # | 规约 |
|---|---|
| **进入入口** | USER_REVIEW 或 APPROVED 显示 `[编辑章节正文]`。只读条件命中时说明原因，其他状态无编辑入口。 |
| **编辑器** | **TipTap** WYSIWYG markdown 编辑器（基于 ProseMirror，默认隐藏 markdown 源码，作者只见富文本视觉，类 Word 体验）；顶部工具栏 `[B] [I] [H1▾] [• 列表] [❝ 引用] [↶] [↷]`；右侧 `[</> 源码]` toggle 默认关闭，供懂 markdown 的高级作者用；支持 Ctrl+B / Ctrl+I 等快捷键 + Word / Docs 粘贴自动转 markdown；编辑器内置字符级 undo / redo（Ctrl+Z/Y），与项目级 undo/redo 分开；支持的 markdown 子集：段落 / H1-H4 / 粗体 / 斜体 / 有序无序列表 / 引用 / 行内代码 / 代码块 / 链接 / 分隔线。输入含表格 / raw HTML / 自定义扩展等未支持结构时，必须原字节保留并进入带明确提示的 source-only fail-closed；用户移除全部未支持结构前不得走富文本 serializer，禁止静默丢内容。 |
| **本章创作意图** | 编辑器内侧栏直接编辑当前 Rule 的 author intents；显示 Rule revision 与保存状态。新增/修改意图后重审 toggle 强制 on；Reviewer 把它视为有意变化而非豁免。M1 不自动写 Outline/图谱。 |
| **草稿状态指示** | 有未发布草稿时显示黄色横幅、最后修改时间和可用操作 `[继续编辑] [丢弃] [对比当前版本]`。编辑区区分已保存到云、保存中、失败可重试和仅存本机。未核实保存成功不得展示成功状态。 |
| **退出 / 保存按钮** | 工具栏右侧三按钮 `[保存版本]`（主，触发 L3） / `[丢弃]`（次，二次确认后调用服务端 discard，重读核实后仅清工作副本） / `[退出编辑]`（点击或导航离开时若有未保存改动弹三选项弹窗：保存为版本 / 保留草稿稍后再编 / 丢弃改动） |
| **保存版本弹窗** | 输入框 `版本备注（可选）` 默认 `Manual edit at HH:MM` + 永久 toggle `[ ] 保存后重新提交审核`（Rule basis 未变化时默认 off，commit 后自动重置） + 启发式建议（改动 > 200 字符 / 改动段落数 > 2 / 涉及对话引号 / 涉及人物名时自动勾选并提示"建议重审"）；Rule/intent revision 新于 latest report 时 toggle 强制 on 且不可关闭 + `[确认保存]` |
| **多 tab / 启动恢复冲突弹窗** | 按上方启动矩阵列出实际版本。支持逐行查看、复制、明确选择和稍后处理，不自动合并。 |
| **状态机过渡** | 默认 commit 不改 status（USER_REVIEW → USER_REVIEW、APPROVED → APPROVED），commit message `[author] edit: <subject>`；toggle 开启时 USER_REVIEW / APPROVED → REVIEWING，commit message `[author] re-review: <subject>`；APPROVED 后走重审需明确开启 toggle 避免误触，commit message 含 `re-review after approved` 上下文（详细规约见 ../cross-cutting/git-governance.md §2） |

## Phase 2 演进

| Phase 2 工作 | 落地点 | Phase 1 预留 |
|---|---|---|
| 字段级 OT/CRDT（多 tab 编辑同一段落不冲突） | Yjs / ShareDB 重写编辑器 | revision / draft_revision 字段保留作 fallback；EventStore 已记录字段级事件 |
| 多人实时协作（Presence + 协同光标） | 新增 WebSocket 通道 + Y.Awareness（与现有 SSE 并存） | EventEnvelope 抽象已与传输层解耦；sticky session 已稳定单实例 |
| **真正的自动版本保存（L4 自动 commit）** | (1) USER_REVIEW 阶段每次状态变化（如 Reviewer 出报告 / 用户做出 review 决策）自动 commit；(2) 作者编辑模式按 1 / 5 分钟节奏自动 commit；版本列表通过 commit message tag 区分"自动" vs "作者主动 / Writer 生成"，UI 默认折叠"自动"项 | git 仓库结构 + 4 个版本 API 已就位；只需新增定时器 + commit message 规约 |
| 离线编辑的 CRDT 同步（多端冲突自动合并） | CRDT 天然支持 | Phase 1 已支持基础离线（PWA + IndexedDB + Background Sync，详见 §10.9）；CRDT 是 Phase 2 升级 |
| 图谱定位回源头工作台 | 图谱节点点击跳转大纲 / 细纲 / 章节段落 | §6.0 派生性原则已锁定方向 |



## 关联文档

- `../architecture.md §10.8` — 前后端状态同步协议（含状态分层 + 事件传输层 + 本节为 §10.8.3）
- `../cross-cutting/concurrency-w-plus.md` — W+ 并发方案（编辑器 draft_revision 行级乐观锁）
- `pwa-offline.md` — PWA 离线编辑与 L1 localStorage 协同
- `../archive/progress.md` — 2026-04-27 P0 D1-D7 + A1-A6 决议
