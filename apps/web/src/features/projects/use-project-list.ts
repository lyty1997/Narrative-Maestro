"use client";

/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供 Project infinite query hook，并把合法 cursor chain 投影为唯一权威项目列表。
 */

import { useQueryClient, type InfiniteData, type Query } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";

import { isTemporaryApiReadFailure } from "../../api/client.ts";
import { qk } from "../../api/query-keys.ts";
import {
  hasVerifiedCursorPages,
  createProjectListInfiniteQueryOptions,
  CursorReadAuthorityError,
  withCursorChain
} from "../../api/query-options.ts";
import { useCursorList, type CursorListResult } from "../../api/use-cursor-list.ts";
import { fetchProjectListPage, type ProjectListItem, type ProjectListPage } from "./api.ts";

const EMPTY_PROJECTS: readonly ProjectListItem[] = Object.freeze([]);

type ProjectPages = InfiniteData<ProjectListPage, string | null>;
type ProjectQuery = Pick<Query<ProjectListPage, Error, ProjectPages>, "state">;
export type ProjectListProjectionFailure = "invalid_page_chain" | "repeated_cursor" | "duplicate_project";

export class ProjectListProjectionError extends Error {
  override readonly name = "ProjectListProjectionError";
  readonly reason: ProjectListProjectionFailure;

  constructor(reason: ProjectListProjectionFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

class ProjectPageChain {
  readonly rows: ProjectListItem[] = [];
  private readonly ids = new Set<string>();
  private readonly cursors = new Set<string | null>();
  private next: string | null = null;

  append(page: ProjectListPage, pageParam: string | null | undefined): void {
    if (pageParam === undefined || pageParam !== this.next || page.cursor !== pageParam) {
      throw new ProjectListProjectionError(
        "invalid_page_chain",
        "Project list 当前页必须由上一页 next_cursor 精确推进"
      );
    }
    if (this.cursors.has(pageParam)) {
      throw new ProjectListProjectionError("repeated_cursor", "Project list cursor chain 出现重复页");
    }
    this.cursors.add(pageParam);
    if (page.next_cursor !== null && this.cursors.has(page.next_cursor)) {
      throw new ProjectListProjectionError("repeated_cursor", "Project list next_cursor 回指已加载页面");
    }
    for (const project of page.items) {
      const id = project.id.toLowerCase();
      if (this.ids.has(id)) {
        throw new ProjectListProjectionError(
          "duplicate_project",
          "Project list 不接受跨页或页内重复 project ID"
        );
      }
      this.ids.add(id);
      this.rows.push(project);
    }
    this.next = page.next_cursor;
  }

  restore(data: ProjectPages): void {
    if (data.pages.length !== data.pageParams.length)
      throw new ProjectListProjectionError(
        "invalid_page_chain",
        "Project list pages 与 pageParams 数量不一致"
      );
    for (const [index, page] of data.pages.entries()) this.append(page, data.pageParams[index]);
  }
}

type ProjectRows = readonly ProjectListItem[];

export function projectAuthoritativeProjects(data: ProjectPages): ProjectRows {
  const chain = new ProjectPageChain();
  chain.restore(data);
  return Object.freeze(chain.rows);
}

function selectProjects(data: ProjectPages): ProjectRows | ProjectListProjectionError {
  try {
    return projectAuthoritativeProjects(data);
  } catch (error) {
    if (error instanceof ProjectListProjectionError) return error;
    throw error;
  }
}

export type ProjectListQueryResult = CursorListResult<ProjectRows> & {
  readonly projects: readonly ProjectListItem[];
};

export function useProjectList(): ProjectListQueryResult {
  const client = useQueryClient();
  const options = useMemo(
    () => ({
      ...createProjectListInfiniteQueryOptions(
        withCursorChain(client, qk.projects(), fetchProjectListPage, () => new ProjectPageChain())
      ),
      select: selectProjects
    }),
    [client]
  );
  const pageAccess = useCallback(
    (entry: ProjectQuery) => {
      const { data, error } = entry.state;
      if (
        !data ||
        (error && !(error instanceof CursorReadAuthorityError) && !isTemporaryApiReadFailure(error))
      )
        return "stop";
      if (selectProjects(data) instanceof ProjectListProjectionError) return "stop";
      return hasVerifiedCursorPages(client, entry) ? "next" : "refresh";
    },
    [client]
  );
  const { result, rows } = useCursorList(
    options,
    pageAccess,
    () => new CursorReadAuthorityError("项目列表已失效，请刷新")
  );
  return { ...result, projects: rows ?? EMPTY_PROJECTS };
}
