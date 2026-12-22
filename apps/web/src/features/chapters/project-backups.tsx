/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：仅在获准进入项目后逐章检查当前账号的过期发布备份。
 */

"use client";

import type { AuthMeResponse } from "@narrative-maestro/shared";
import * as React from "react";
import { getDefaultAuthEpochCoordinator } from "../../api/browser-auth-epoch-platform.ts";
import { ApiError } from "../../api/client.ts";
import { withQueryReadTimeout } from "../../api/query-cache.ts";
import { createQueryOperationContextOwner } from "../../api/query-options.ts";
import { useAuthSession } from "../auth/provider.tsx";
import { localChapterIds } from "../editor/local-drafts.ts";
import { chapterStore } from "./chapter-writing.ts";
import { fetchChapterDetail } from "./detail-api.ts";

export async function collectProjectBackups(
  session: AuthMeResponse,
  projectId: string,
  signal: AbortSignal
): Promise<boolean> {
  const auth = getDefaultAuthEpochCoordinator();
  const epoch = auth.captureLease();
  const scope = { tenantId: session.tenant.id, userId: session.user.id, projectId };
  const chapters = localChapterIds(scope, window.localStorage);
  let complete = true;
  const owner = AbortSignal.any([signal, epoch.signal]);
  for (const chapterId of chapters) {
    owner.throwIfAborted();
    auth.assertCurrent(epoch);
    try {
      // 不把清理用的权限检查交给展示缓存，也不失效正在编辑的章节。
      const chapter = await withQueryReadTimeout(owner, (current) =>
        fetchChapterDetail(
          { chapter_id: chapterId, include_content: "false" },
          createQueryOperationContextOwner()(current)
        )
      );
      owner.throwIfAborted();
      auth.assertCurrent(epoch);
      if (chapter.project_id.toLowerCase() !== projectId) continue;
      const store = chapterStore({ projectId, chapterId }, session);
      const result = await store.collect(owner);
      if (typeof result !== "string" && result.reason !== "foreign" && result.reason !== "corrupt")
        complete = false;
    } catch (error) {
      if (error instanceof ApiError && (error.httpStatus === 403 || error.httpStatus === 404)) continue;
      if (owner.aborted || (error instanceof ApiError && error.httpStatus === 401)) throw error;
      complete = false;
    }
  }
  return complete;
}

export function ProjectBackups({ projectId }: Readonly<{ projectId: string }>): React.ReactNode {
  const { state } = useAuthSession();
  const session = state.kind === "authenticated" ? state.session : null;
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    if (!session) return;
    const owner = new AbortController();
    const done = (ok: boolean): void => {
      if (!owner.signal.aborted) setFailed(!ok);
    };
    void collectProjectBackups(session, projectId, owner.signal).then(done, () => {
      done(false);
    });
    return () => {
      owner.abort();
    };
  }, [projectId, session]);
  return failed ? <p role="status">这台设备上的正式版备份还没检查完，原有副本已保留。</p> : null;
}
