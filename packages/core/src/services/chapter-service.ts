/**
 * ChapterService facade（§8.2 / §8.3）。入参/出参均为 domain。
 * publish 走跨存储「先 Gitea commit → 后 PG」顺序（§7.3），状态迁移先经 ALLOWED_CHAPTER_TRANSITIONS 校验。
 */
import type { CommandContext, RequestContext, TenantContext } from "../context.ts";
import type { CreateChapterCommand, PublishChapterCommand } from "../domain/commands.ts";
import type { ChapterRecord, ChapterVersionRecord } from "../domain/records.ts";

export interface ChapterService {
  // 校验项目属于当前 tenant + 章节号唯一 +（若带 ruleId）规则存在且属本 tenant 否则 rule.not_found → 写 chapters + append chapter.created。
  createChapter(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: CreateChapterCommand,
    opts: CommandContext
  ): Promise<ChapterRecord>;

  // 校验 revision / git_ref → Gitea commit（或复用 content_hash）→ 更新 chapters + 写 chapter_versions + append。
  publish(
    ctx: TenantContext,
    requestContext: RequestContext,
    command: PublishChapterCommand,
    opts: CommandContext
  ): Promise<{ chapter: ChapterRecord; version: ChapterVersionRecord }>;
}
