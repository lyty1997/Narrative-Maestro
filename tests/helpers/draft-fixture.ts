/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为章节装载、保存、冲突、发布和回退测试提供同一份 L2 线协议样本。
 */

import type { DraftResource, DraftPatchRequest, DraftPatchResponse } from "@narrative-maestro/shared";

// 与 Writer 夹具使用相同章节。当前正式版已从 (7,A) 换为 (8,B)，L2 保留原依据。
const known = {
  chapter_id: "018f0000-0000-7000-8000-000000000102",
  draft_revision: 4,
  draft_base_chapter_revision: 7,
  draft_base_git_ref: "a".repeat(40),
  draft_content_temp: "待比较的原稿。\r\n𠮷\n",
  draft_session_id: "018f0000-0000-7000-8000-000000000401",
  draft_updated_at: "2026-05-26T00:00:01.000Z",
  has_unpublished_draft: true
} satisfies DraftResource;
const unknown = {
  ...known,
  draft_base_chapter_revision: null,
  draft_base_git_ref: null
} satisfies DraftResource;
const absent = {
  ...unknown,
  draft_content_temp: null,
  draft_session_id: null,
  draft_updated_at: null,
  has_unpublished_draft: false
} satisfies DraftResource;
const ordinary = {
  chapter_revision: 8,
  base_git_ref: "b".repeat(40),
  draft_revision: 4,
  draft_content_temp: known.draft_content_temp,
  draft_session_id: "018f0000-0000-7000-8000-000000000402",
  client_updated_at: "2026-05-26T00:00:02.000Z"
} satisfies DraftPatchRequest;
const adopted = {
  chapter_id: known.chapter_id,
  draft_revision: 5,
  draft_base_chapter_revision: ordinary.chapter_revision,
  draft_base_git_ref: ordinary.base_git_ref,
  draft_updated_at: "2026-05-26T00:00:03.000Z",
  sync_status: "saved_to_l2"
} satisfies DraftPatchResponse;
const current = {
  ...known,
  draft_content_temp: "另一台设备已保存",
  draft_session_id: ordinary.draft_session_id,
  draft_revision: adopted.draft_revision,
  draft_base_chapter_revision: 8,
  draft_base_git_ref: ordinary.base_git_ref,
  draft_updated_at: adopted.draft_updated_at
} satisfies DraftResource;

export const draftSamples = {
  known,
  unknown,
  absent,
  empty: { ...known, draft_content_temp: "" } satisfies DraftResource,
  unpublished: { ...known, draft_base_git_ref: null } satisfies DraftResource,
  ordinary,
  adopt: { ...ordinary, adopt_current_base: true } satisfies DraftPatchRequest,
  adopted,
  current
} as const;
