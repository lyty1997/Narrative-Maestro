/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：以编译期反例守卫 Query key 完整输入与 Zustand 服务端实体边界。
 */

import { qk } from "../../apps/web/src/api/query-keys.ts";
import { useWorkspaceUiStore } from "../../apps/web/src/stores/workspace-ui-store.ts";

const PROJECT_ID = "018f0000-0000-7000-8000-000000000031";
const CHAPTER_ID = "018f0000-0000-7000-8000-000000000032";

void qk.rules(PROJECT_ID, { chapter_number: 1 });
void qk.chapter(CHAPTER_ID, false);
void qk.chapter(CHAPTER_ID, true);

// @ts-expect-error Chapter detail 的 includeContent 是完整 cache identity，禁止缺省。
qk.chapter(CHAPTER_ID);

// @ts-expect-error tenant 由服务端 session 推导，不是前端可选择的 query filter。
qk.rules(PROJECT_ID, { tenant_id: "018f0000-0000-7000-8000-000000000033" });

// @ts-expect-error query key 是 readonly tuple，调用方不得原地改变 cache identity。
qk.projects()[0] = "tenant";

// @ts-expect-error Zustand 只保存 UI state，不能镜像 Chapter 服务端实体。
useWorkspaceUiStore.setState({ chapter: { id: CHAPTER_ID, revision: 1 } });
