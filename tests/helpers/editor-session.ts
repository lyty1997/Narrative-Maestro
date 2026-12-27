/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用真实章节路由、缓存与受控 HTTP 组合登录、独占权和三层草稿样本。
 */

import {
  ChapterPublishRequestSchema,
  createUuidV7,
  DraftPatchRequestSchema,
  ReviewDecisionSchema,
  type ChapterResource,
  type DraftResource
} from "@narrative-maestro/shared";
import { fireEvent, screen, within } from "@testing-library/react";
import { beforeEach, vi } from "vitest";
import { getDefaultAuthEpochCoordinator } from "../../apps/web/src/api/browser-auth-epoch-platform.ts";
import type {
  AuthTransitionCheckpointConsumer,
  AuthTransitionMemoryConsumer
} from "../../apps/web/src/features/auth/cleanup.ts";
import {
  LocalDraftSchema,
  emptyLocalDraft,
  type LocalDraftRecord
} from "../../apps/web/src/features/editor/draft-record.ts";
import { chapterPartitionKey } from "../../apps/web/src/features/chapters/chapter-lock.ts";
import { installChapterLocks } from "./browser-chapter-locks.ts";
import { mountChapterWorkspace, setupChapterBrowser, workspaceProject } from "./chapter-workspace.ts";
import { draftSamples as d } from "./draft-fixture.ts";
import { setupEditorDialogs } from "./editor-dialog.ts";
import { pending, backup } from "./editor-startup.ts";
import { partition, userSession } from "./local-drafts.ts";
import { PublishFixture } from "./publish.ts";
import { api, info, body, history, draft, report, receipt } from "./revert.ts";
import { historyReply } from "./versions.ts";
import { CHAPTER, PROJECT } from "./writer-fixture.ts";
import { planReply, writerJson } from "./writer-stream.ts";

export const checkpoints = new Set<AuthTransitionCheckpointConsumer>();
export const memories = new Set<AuthTransitionMemoryConsumer>();
export const editorAuth = {
  state: { kind: "authenticated", session: userSession },
  registerCheckpointConsumer: (consumer: AuthTransitionCheckpointConsumer) => {
    checkpoints.add(consumer);
    return () => {
      checkpoints.delete(consumer);
    };
  },
  registerMemoryConsumer: (consumer: AuthTransitionMemoryConsumer) => {
    memories.add(consumer);
    return () => {
      memories.delete(consumer);
    };
  }
};

export const storageKey = "nm:drafts:v2:" + chapterPartitionKey(partition);
export const me = "/api/v1/auth/me",
  project = "/api/v1/projects/" + PROJECT;
export const publish = api + "/publish",
  discard = api + "/draft/discard",
  decide = api + "/review-decisions";
export const entry = "编辑章节正文";
export const shell = () => within(screen.getByRole("region", { name: "作者编辑" }));
export const button = (name: string) => screen.getByRole("button", { name });
export async function click(name: string): Promise<void> {
  const node = await screen.findByRole("button", { name });
  fireEvent.click(node);
}
export const source = () => screen.getByRole("textbox", { name: "正文与格式标记" });
export function change(value: string): void {
  fireEvent.change(source(), { target: { value } });
}
export function setupEditorRoute(): void {
  setupEditorDialogs();
  setupChapterBrowser();
  beforeEach(async () => {
    await getDefaultAuthEpochCoordinator().start();
    checkpoints.clear();
    memories.clear();
    sessionStorage.clear();
  });
}
export function savedLocal(): LocalDraftRecord | null {
  const raw = localStorage.getItem(storageKey);
  return raw === null ? null : LocalDraftSchema.parse(JSON.parse(raw));
}
export function seedLocal(working: string | null, committed = false, old = false): string {
  const auth_epoch = old ? partition.authEpoch : getDefaultAuthEpochCoordinator().captureLease().epochId;
  const raw = JSON.stringify({
    ...emptyLocalDraft(partition),
    working: working === null ? null : { ...pending, auth_epoch, content: working },
    backup: committed ? { ...backup, auth_epoch, last_synced_at: Date.now() } : null
  });
  localStorage.setItem(storageKey, raw);
  return raw;
}

export function denyBackup() {
  const save = localStorage.setItem.bind(localStorage);
  const temporary = sessionStorage.setItem.bind(sessionStorage);
  return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k, v) {
    if (k === storageKey) throw new DOMException("本机配额", "QuotaExceededError");
    if (this === localStorage) save(k, v);
    else temporary(k, v);
  });
}

export function editorFixture(initial: DraftResource = d.absent, changes: Partial<ChapterResource> = {}) {
  const f = new PublishFixture();
  f.changes = { latest_review: report, ...changes };
  f.draft = initial;
  const locks = installChapterLocks();
  const writes: { path: string; key: string; data: unknown }[] = [];
  const read = vi.fn((): Response | Promise<Response> => writerJson(f.draft));
  const account = vi.fn((): Response | Promise<Response> => writerJson(userSession));
  const workspace = vi.fn((): Response | Promise<Response> => writerJson(workspaceProject));
  const save = vi.fn((data: string): Response | Promise<Response> =>
    writerJson(
      f.committed({
        chapterId: CHAPTER,
        traceId: createUuidV7(),
        body: DraftPatchRequestSchema.parse(JSON.parse(data))
      })
    )
  );
  const send = vi.fn((data: string, key: string): Response | Promise<Response> =>
    receipt(
      f.commitPublish({
        body: ChapterPublishRequestSchema.parse(JSON.parse(data)),
        identity: { idempotencyKey: key }
      })
    )
  );
  const drop = vi.fn((): Response | Promise<Response> => {
    const had = f.draft.has_unpublished_draft;
    if (had) f.draft = { ...d.absent, draft_revision: f.draft.draft_revision + 1 };
    return writerJson({
      chapter_id: CHAPTER,
      has_unpublished_draft: false,
      discarded: had,
      draft_revision: f.draft.draft_revision
    });
  });
  const chapter = vi.fn((): Response | Promise<Response> => writerJson(f.snapshot().chapter));
  const metadata = vi.fn((): Response | Promise<Response> => writerJson(f.snapshot().metadata));
  const workbench = () => {
    const { metadata: current } = f.snapshot();
    return {
      project_id: PROJECT,
      chapter_id: CHAPTER,
      chapter_revision: current.revision,
      git_ref: current.git_ref,
      current_version_id: null,
      catalog_revision: 1,
      story_order_revision: 1,
      draft: f.draft,
      draft_editable: true,
      approval: null,
      pending_reason: current.git_ref === null ? "no_version" : "version_unverified",
      review: null,
      report: null,
      unresolved: []
    };
  };
  const eligibility = vi.fn((): Response | Promise<Response> => writerJson(workbench()));
  const serve = (path: string, init: RequestInit): Response | Promise<Response> => {
    if (init.method === "GET") {
      if (path === me) return account();
      if (path === project) return workspace();
      if (path === info) return metadata();
      if (path === body) return chapter();
      if (path === draft) return read();
      if (path === api + "/workbench?include_draft_eligibility=true") return eligibility();
      if (path === "/api/v1/chapters/" + CHAPTER + "/plan") return planReply(f.rule);
      if (path === history) return historyReply(f.history);
    }
    if (typeof init.body !== "string") throw Error("未约定的读取 " + path);
    const data = init.body,
      key = new Headers(init.headers).get("idempotency-key") ?? "";
    writes.push({ path, key, data: JSON.parse(data) });
    if (path === draft && init.method === "PATCH") return save(data);
    if (path === publish && init.method === "POST") return send(data, key);
    if (path === discard && init.method === "POST") return drop();
    if (path === decide && init.method === "POST") {
      const { decision } = JSON.parse(data) as { decision: unknown };
      f.changes = {
        ...f.changes,
        status: ReviewDecisionSchema.parse(decision),
        revision: f.snapshot().metadata.revision + 1
      };
      return writerJson(f.snapshot().metadata);
    }
    throw Error("未约定的写入 " + path);
  };
  async function open() {
    const view = await mountChapterWorkspace(serve, true, "OUTLINE");
    return view;
  }
  return {
    f,
    locks,
    account,
    workspace,
    chapter,
    metadata,
    read,
    eligibility,
    workbench,
    save,
    send,
    drop,
    writes,
    serve,
    open
  };
}
