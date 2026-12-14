/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：提供使用同章独占权、真实本地适配器与可控云端响应的编辑器同步夹具。
 */

import {
  type ChapterResource,
  type DraftResource,
  type DraftPatchResponse,
  type ErrorCode,
  createUuidV7
} from "@narrative-maestro/shared";
import { ApiError } from "../../apps/web/src/api/client.ts";
import type { ChapterWriteLease } from "../../apps/web/src/features/chapters/write-access.ts";
import {
  emptyLocalDraft,
  type WorkingCopy,
  type LocalCopies
} from "../../apps/web/src/features/editor/draft-record.ts";
import { DraftSync } from "../../apps/web/src/features/editor/draft-sync.ts";
import type { DraftPorts, DraftWrite } from "../../apps/web/src/features/editor/draft-transport.ts";
import type { LocalDraftStore } from "../../apps/web/src/features/editor/local-drafts.ts";
import { resolveEditorStartup, type EditorRead } from "../../apps/web/src/features/editor/startup.ts";
import type { ActiveDraftState, DraftEdit } from "../../apps/web/src/features/editor/sync-state.ts";
import { draftSamples } from "./draft-fixture.ts";
import { backup, startup } from "./editor-startup.ts";
import { copies, LocalEnvironment, partition, take } from "./local-drafts.ts";

export function blocked<T>(): {
  promise: Promise<T>;
  finish: (value: T) => void;
  fail: (error: Error) => void;
} {
  let finish!: (value: T) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<T>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  return { promise, finish, fail };
}

export function denied(httpStatus = 409, errorCode: ErrorCode = "chapter.draft_revision_conflict"): ApiError {
  return new ApiError({
    httpStatus,
    errorCode,
    params: {},
    requestId: createUuidV7(),
    traceId: createUuidV7()
  });
}

export class DraftFixture {
  readonly env = new LocalEnvironment();
  authorised = true;
  readonly store: LocalDraftStore = this.env.store({}, () => this.authorised);
  #lease: ChapterWriteLease | undefined;
  sync: DraftSync | undefined;
  get lease(): ChapterWriteLease {
    if (!this.#lease) throw new Error("没有取得锁");
    return this.#lease;
  }
  set lease(value: ChapterWriteLease) {
    this.#lease = value;
  }
  close(): void {
    this.sync?.destroy();
    this.#lease?.release();
  }
  draft: DraftResource = draftSamples.absent;
  changes: Partial<ChapterResource> = {};
  readonly attempts: DraftWrite[] = [];
  readonly starts: number[] = [];
  readonly checkpoints: (string | null)[] = [];
  reads = 0;
  available = true;
  inFlight = 0;
  peak = 0;

  readonly snapshot = (): EditorRead => startup(copies(this.store.read()), this.draft, this.changes);

  readonly committed = (write: DraftWrite): DraftPatchResponse => {
    const { body } = write;
    if (this.draft.draft_revision !== body.draft_revision) throw denied();
    const next = {
      chapter_id: write.chapterId,
      draft_revision: body.draft_revision + 1,
      draft_base_chapter_revision: body.chapter_revision,
      draft_base_git_ref: body.base_git_ref,
      draft_updated_at: new Date().toISOString()
    };
    this.draft = {
      ...next,
      has_unpublished_draft: true,
      draft_content_temp: body.draft_content_temp,
      draft_session_id: body.draft_session_id
    };
    return { ...next, sync_status: "saved_to_l2" };
  };
  commit(index: number): DraftPatchResponse {
    const write = this.attempts[index];
    if (!write) throw new Error("没有对应的草稿请求");
    return this.committed(write);
  }

  handler: DraftPorts["send"] = (write) => Promise.resolve(this.committed(write));
  read: DraftPorts["reread"] = () => Promise.resolve(this.snapshot());

  readonly ports: DraftPorts = {
    current: (state) =>
      this.available &&
      state.baseline.chapter_revision === (this.changes.revision ?? 7) &&
      state.status === (this.changes.status ?? "USER_REVIEW") &&
      state.baseline.draft_revision === this.draft.draft_revision,
    send: async (write, signal, guard) => {
      this.attempts.push(write);
      this.starts.push(Date.now());
      this.checkpoints.push(this.copies.working?.content ?? null);
      this.inFlight++;
      this.peak = Math.max(this.peak, this.inFlight);
      try {
        return await this.handler(write, signal, guard);
      } finally {
        this.inFlight--;
      }
    },
    reread: (signal, trace) => {
      this.reads++;
      return this.read(signal, trace);
    }
  };

  async open(
    draft: DraftResource = draftSamples.absent,
    working: WorkingCopy | null = null,
    changes: Partial<ChapterResource> = {}
  ): Promise<DraftSync> {
    this.draft = draft;
    this.changes = changes;
    this.lease = await take(this.store.lock);
    this.env.raw.set(this.store.key, JSON.stringify({ ...emptyLocalDraft(partition), working, backup }));
    const result = resolveEditorStartup(startup(this.store.read(), draft, changes));
    const instance = DraftSync.open(result, this.store, this.lease, this.ports);
    if (!instance) throw new Error("测试需要独占的编辑或冲突状态");
    this.sync = instance;
    return instance;
  }
  get state(): ActiveDraftState {
    if (!this.sync) throw new Error("没有启动编辑器");
    const state = this.sync.getSnapshot();
    if (state.kind === "stopped") throw new Error("编辑器已经关闭");
    return state;
  }
  get edit(): DraftEdit {
    if (!this.state.edit) throw new Error("没有已载入的正文");
    return this.state.edit;
  }
  get copies(): LocalCopies {
    return copies(this.store.read());
  }
  get raw(): string | undefined {
    return this.env.raw.get(this.store.key);
  }
}
