/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为版本回退提供可逐项替换的历史、规则、原稿和前向提交响应。
 */

import {
  ERROR_HTTP_STATUS,
  type ChapterRevertRequest,
  type ChapterVersionResource,
  type DraftResource,
  type RuleResource,
  type ErrorCode
} from "@narrative-maestro/shared";
import { draftSamples } from "./draft-fixture.ts";
import {
  CHAPTER,
  PROJECT,
  EVENT,
  SHA,
  RULE,
  TASK,
  OTHER,
  writerReviewed,
  writerRule
} from "./writer-fixture.ts";
import { latest, revision, initial, historyReply, versionBody, difference } from "./versions.ts";
import { writerFailure, writerJson } from "./writer-stream.ts";

export const api = "/api/v1/chapters/" + CHAPTER;
export const route = { projectId: PROJECT, chapterId: CHAPTER };
export const info = api + "?include_content=false",
  body = api + "?include_content=true",
  draft = api + "/draft",
  history = api + "/versions?limit=20";
export const forward = {
  ...latest,
  sha: "d".repeat(40),
  message: "[author] revert: 恢复渡口",
  created_at: "2026-12-13T17:24:45Z"
};
const old = writerReviewed().latest_review;
if (!old) throw new Error("缺少审核样本");
export const report = {
  ...old,
  reviewed_chapter_revision: 6,
  reviewed_rule_id: RULE,
  reviewed_rule_revision: 7,
  reviewed_author_intent_ids: []
};
export const current = writerReviewed({
  revision: 7,
  draft_revision: 4,
  has_unpublished_draft: true,
  draft_updated_at: draftSamples.known.draft_updated_at,
  latest_review: report
});
export function revertFailure(error_code: ErrorCode): Response {
  const status = ERROR_HTTP_STATUS[error_code];
  const extra =
    error_code === "content_safety.revert_blocked"
      ? {
          params: { source: "commit", severity: "warning", blocked_terms_count: 1 },
          blocked_terms: [
            { term: "违禁词", severity: "warning", category: "policy", positions: [{ start: 2, end: 5 }] }
          ],
          blocked_terms_truncated: false
        }
      : error_code === "chapter.revision_conflict" || error_code === "rule.revision_conflict"
        ? {
            current:
              error_code === "rule.revision_conflict"
                ? writerRule({ revision: 8 })
                : { ...current, revision: 8 }
          }
        : null;
  return extra
    ? Response.json({ error_code, params: {}, request_id: OTHER, trace_id: TASK, ...extra }, { status })
    : writerFailure(error_code, status);
}
export function receipt(item: ChapterVersionResource = forward): Response {
  return Response.json({ data: item, meta: { request_id: OTHER, trace_id: TASK } }, { status: 201 });
}

export function revertServer() {
  const posts: { body: ChapterRevertRequest; key: string | null; trace: string | null }[] = [];
  const state = {
    chapter: current,
    rule: writerRule() as RuleResource | null,
    draft: draftSamples.known as DraftResource,
    versions: [latest, revision, initial] as ChapterVersionResource[]
  };
  const server = {
    rule: (): Response | Promise<Response> => historyReply(state.rule ? [state.rule] : []),
    info: (): Response | Promise<Response> => writerJson(state.chapter),
    body: (): Response | Promise<Response> =>
      writerJson({
        ...state.chapter,
        content_markdown:
          state.chapter.git_ref === SHA
            ? versionBody(latest).content_markdown
            : versionBody(revision).content_markdown
      }),
    draft: (): Response | Promise<Response> => writerJson(state.draft),
    history: (): Response | Promise<Response> => historyReply(state.versions),
    version: (item: ChapterVersionResource): Response | Promise<Response> =>
      writerJson({
        ...versionBody(item),
        ...(item.sha === forward.sha ? { content_markdown: versionBody(revision).content_markdown } : {})
      }),
    revert: (input: ChapterRevertRequest): Response | Promise<Response> => {
      const same = input.target_sha === state.chapter.git_ref;
      // 服务端以本次说明生成回执，同版复用不会改写列表中的历史备注。
      const version = { ...(same ? latest : forward), message: input.commit_message };
      if (!same) state.versions = [version, ...state.versions];
      state.chapter = {
        ...state.chapter,
        git_ref: version.sha,
        revision: state.chapter.revision + Number(input.submit_for_review) + Number(!same),
        ...(input.submit_for_review
          ? {
              status: "REVIEWING",
              auto_review: { request_id: EVENT, source: "chapter_revert", status: "queued" }
            }
          : {})
      };
      return receipt(version);
    }
  };
  const serve = (path: string, init: RequestInit): Response | Promise<Response> => {
    if (init.method === "GET") {
      if (path === info) return server.info();
      if (path === body) return server.body();
      if (path === draft) return server.draft();
      if (path === history) return server.history();
      if (path.startsWith("/api/v1/projects/" + PROJECT + "/rules?")) return server.rule();
      if (path.startsWith(api + "/versions/")) {
        const version = state.versions.find((item) => path.endsWith("/" + item.sha));
        if (version) return server.version(version);
      }
      if (path.startsWith(api + "/diff?")) {
        const query = new URL(path, "https://test.invalid").searchParams;
        return writerJson(difference(query.get("base") ?? "", query.get("head") ?? ""));
      }
    }
    if (path === api + "/revert" && init.method === "POST" && typeof init.body === "string") {
      const headers = new Headers(init.headers);
      const input = JSON.parse(init.body) as ChapterRevertRequest;
      posts.push({ body: input, key: headers.get("Idempotency-Key"), trace: headers.get("X-Trace-Id") });
      return server.revert(input);
    }
    throw new Error("非预期请求 " + path);
  };
  return { state, server, posts, serve };
}
