/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：定义章节版本仓储接口与数据访问契约。
 */

/**
 * ChapterVersionRepository 边界（§6.3 / chapter-publish-spec §4.2）——承载 `chapter_versions` 表（章节版本台账）。
 *
 * 表是 **append-only**：DB 层有 BEFORE UPDATE/DELETE 触发器硬拒 + 仅授 SELECT/INSERT（migration 0001），
 * 故本接口只有「插入 + 查询」，无 update/delete。commit message **不存本表**（D5：message 是 git commit 信息，
 * 由 service 向 Gitea 取后拼装；本表的 note 是可选「版本备注」，与 commit message 正交）。
 *
 * P3（#22）只需 insertVersion + findByGitRef；listVersions（游标分页 + 拼 Gitea message）留 P4（#23）。
 */
import type { UUIDv7 } from "@narrative-maestro/shared";

import type { ChapterId, Page, PageQuery, ProjectId, TenantId, UserId } from "../context.ts";
import type { ChapterRecord, ChapterVersionRecord } from "../domain/records.ts";

export type ChapterVersionRecordPage = Page<ChapterVersionRecord>;

// 版本来源：writer（AI 初稿）/ author（用户 publish）/ revert（回退新 commit）。与 chapter_versions.source（PG text）取值集合一致。
export type ChapterVersionSource = "writer" | "author" | "revert";

// append-only 插入入参（§6.3）。id 由 service 用 UUIDv7 预生成；note 为可选版本备注（M1 publish 恒 null）。
export interface ChapterVersionInsert {
  id: UUIDv7;
  tenantId: TenantId;
  projectId: ProjectId;
  chapterId: ChapterId;
  gitRef: string; // 本版本对应的 commit SHA（始终指向本章节文件的 commit，见 chapter-publish-spec D12）
  source: ChapterVersionSource;
  note?: string | null;
  createdByUserId: UserId;
}

export interface ApprovalFact {
  readonly id: UUIDv7;
  readonly mode: "reviewed" | "direct" | "imported";
  readonly versionId: UUIDv7;
  readonly reviewReportId: string | null;
  readonly createdAt: Date;
}
export interface CurrentChapterApproval {
  readonly chapter: ChapterRecord;
  readonly catalogRevision: number;
  readonly storyOrderRevision: number;
  readonly approval: ApprovalFact | null;
  readonly pendingReason: "no_version" | "version_unverified" | "not_approved" | "invalidated" | null;
}

export interface ChapterVersionRepository {
  readCurrentApproval(chapterId: ChapterId): Promise<CurrentChapterApproval | null>;
  // append-only 插入。唯一约束 (tenant_id, project_id, chapter_id, git_ref)——正常流程下调用方已用
  // findByGitRef（无变化短路）+ publishGitRef 乐观锁串行化，使该冲突近乎不可达；真撞上即按 final 冲突拒（见实现注释）。
  insertVersion(input: ChapterVersionInsert): Promise<ChapterVersionRecord>;
  // 按 (chapterId, gitRef) 取版本行（RLS 限本租户）；无变化短路与自愈判定用。命中返回行，否则 null。
  findByGitRef(chapterId: ChapterId, gitRef: string): Promise<ChapterVersionRecord | null>;
  // 版本列表（A.11-P4 / §5）：本章节版本行，keyset 游标分页（created_at desc, git_ref desc）。
  // 仅返回 PG 权威字段（source/author/sha/created_at）；commit message 由 service 联 Gitea listCommits 拼装（D5）。
  listVersions(chapterId: ChapterId, input: PageQuery): Promise<ChapterVersionRecordPage>;
}
