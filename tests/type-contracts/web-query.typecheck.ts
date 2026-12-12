/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以编译期反例守卫 Query key 完整输入与 Zustand 服务端实体边界。
 */

import { qk } from "../../apps/web/src/api/query-keys.ts";
import { CHAPTER_LIST_PAGE_SIZE, PROJECT_LIST_PAGE_SIZE } from "../../apps/web/src/api/query-options.ts";
import { fetchChapterListPage } from "../../apps/web/src/features/chapters/api.ts";
import type { ChapterCreateBody } from "../../apps/web/src/features/chapters/create-api.ts";
import type { ChapterCreateController } from "../../apps/web/src/features/chapters/create-controller.ts";
import { ChapterCreateFormView } from "../../apps/web/src/features/chapters/create-form.tsx";
import { useChapterList } from "../../apps/web/src/features/chapters/use-chapter-list.ts";
import { fetchProjectListPage } from "../../apps/web/src/features/projects/api.ts";
import { useProjectList } from "../../apps/web/src/features/projects/use-project-list.ts";
import { useWorkspaceUiStore } from "../../apps/web/src/stores/workspace-ui-store.ts";
import type { ProjectSummary } from "@narrative-maestro/shared";

const PROJECT_ID = "018f0000-0000-7000-8000-000000000031";
const CHAPTER_ID = "018f0000-0000-7000-8000-000000000032";
const QUERY_OPERATION_CONTEXT = {
  signal: new AbortController().signal,
  traceId: "018f0000-0000-7000-8000-000000000034"
} as const;

void qk.rules(PROJECT_ID, { chapter_number: 1 });
void qk.chapter(CHAPTER_ID, false);
void qk.chapter(CHAPTER_ID, true);

// @ts-expect-error Chapter detail 的 includeContent 是完整 cache identity，禁止缺省。
qk.chapter(CHAPTER_ID);

// @ts-expect-error tenant 由服务端 session 推导，不是前端可选择的 query filter。
qk.rules(PROJECT_ID, { tenant_id: "018f0000-0000-7000-8000-000000000033" });

// @ts-expect-error query key 是 readonly tuple，调用方不得原地改变 cache identity。
qk.projects()[0] = "tenant";

void fetchProjectListPage({ limit: PROJECT_LIST_PAGE_SIZE }, QUERY_OPERATION_CONTEXT);

// @ts-expect-error Project page fetch 必须由 query operation owner 同时提供 signal/trace。
void fetchProjectListPage({ limit: PROJECT_LIST_PAGE_SIZE }, new AbortController().signal);

void fetchProjectListPage(
  // @ts-expect-error Project list 的 status/page-size 不属于 M1 feature 输入。
  { limit: PROJECT_LIST_PAGE_SIZE, status: "INSPIRATION" },
  QUERY_OPERATION_CONTEXT
);

// @ts-expect-error useProjectList 不接受 tenant/status/limit 等集合身份参数。
void useProjectList({ tenant_id: "00000000-0000-7000-8000-000000000033" });

export declare const projectSummary: ProjectSummary;
// @ts-expect-error ProjectSummary 不暴露服务端 tenant 身份。
export type ProjectTenant = typeof projectSummary.tenant_id;
// @ts-expect-error ProjectSummary 不暴露内部 Gitea repo path。
export type ProjectGitRepo = typeof projectSummary.git_repo_path;

type ProjectListHookResult = ReturnType<typeof useProjectList>;
declare const projectedProject: ProjectListHookResult["projects"][number];
// @ts-expect-error 权威 Project row 对消费方只读，不能原地篡改 query projection。
projectedProject.title = "本地改名";

void fetchChapterListPage({ project_id: PROJECT_ID, limit: CHAPTER_LIST_PAGE_SIZE }, QUERY_OPERATION_CONTEXT);
void fetchChapterListPage(
  // @ts-expect-error Chapter list 不允许 status、volume 或自定义 page-size。
  { project_id: PROJECT_ID, limit: CHAPTER_LIST_PAGE_SIZE, status: "BACKLOG" },
  QUERY_OPERATION_CONTEXT
);
// @ts-expect-error Chapter list 的唯一集合输入是 projectId。
void useChapterList(PROJECT_ID, { volume_id: CHAPTER_ID });
type ChapterListHookResult = ReturnType<typeof useChapterList>;
declare const projectedChapter: ChapterListHookResult["chapters"][number];
// @ts-expect-error ChapterSummary 不暴露 tenant，也不允许客户端改写权威行。
projectedChapter.tenant_id = PROJECT_ID;
// @ts-expect-error ChapterSummary 行为只读快照。
projectedChapter.title = "本地改名";

declare const chapterCreateBody: ChapterCreateBody;
// @ts-expect-error 创建请求的规则断言在冻结后不得修改。
chapterCreateBody.rule_id = CHAPTER_ID;
declare const chapterCreateController: ChapterCreateController;
// @ts-expect-error 表单的项目身份只能来自 controller，不接受第二份可能漂移的 projectId。
void ChapterCreateFormView({ controller: chapterCreateController, projectId: PROJECT_ID });

// @ts-expect-error Zustand 只保存 UI state，不能镜像 Chapter 服务端实体。
useWorkspaceUiStore.setState({ chapter: { id: CHAPTER_ID, revision: 1 } });
