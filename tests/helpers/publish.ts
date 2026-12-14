/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：让真实草稿控制器与可控的规则、发布事务和版本读回逐步交接。
 */

import type {
  ChapterResource,
  ChapterVersionResource,
  DraftResource,
  RuleResource
} from "@narrative-maestro/shared";
import type { PublishOperation } from "../../apps/web/src/features/editor/publish-api.ts";
import type { PublishPorts } from "../../apps/web/src/features/editor/publish-authority.ts";
import {
  PublishController,
  type PublishState,
  type PublishProposal
} from "../../apps/web/src/features/editor/publish.ts";
import type { VersionRead } from "../../apps/web/src/features/versions/refresh-version.ts";
import { draftSamples } from "./draft-fixture.ts";
import { DraftFixture, denied } from "./draft-sync.ts";
import { official } from "./editor-startup.ts";
import { report } from "./revert.ts";
import { latest, BASE } from "./versions.ts";
import { OTHER, SHA, TASK, writerRule } from "./writer-fixture.ts";

export class PublishFixture extends DraftFixture {
  readonly commands: PublishOperation[] = [];
  readonly states: PublishState["kind"][] = [];
  readonly results = new Map<string, ChapterVersionResource>();
  readonly retired: PublishOperation[] = [];
  readonly history: ChapterVersionResource[] = [latest];
  rule: RuleResource | null = writerRule();
  ruleReads = 0;
  refreshes = 0;
  fast = false;
  #controller: PublishController | undefined;
  async start(changes: Partial<ChapterResource> = {}, draft: DraftResource = draftSamples.absent) {
    return this.open(draft, null, { latest_review: report, ...changes });
  }

  commitPublish(operation: {
    body: PublishOperation["body"];
    identity: { idempotencyKey: string };
  }): ChapterVersionResource {
    const { body, identity } = operation;
    const existing = this.results.get(identity.idempotencyKey);
    if (existing) return existing;
    const draft = this.draft;
    if (!draft.has_unpublished_draft || draft.draft_revision !== body.draft_revision) throw denied();
    const same = draft.draft_content_temp === (this.changes.content_markdown ?? official);
    const version: ChapterVersionResource = same
      ? (this.history[0] ?? latest)
      : {
          ...latest,
          source: "author",
          author_user_id: TASK,
          sha: body.base_git_ref === SHA ? BASE : SHA,
          message: body.commit_message,
          created_at: "2026-12-14T03:02:01Z"
        };
    if (!same) this.history.unshift(version);
    const revision = body.chapter_revision + Number(!same) + Number(body.submit_for_review);
    this.changes = {
      ...this.changes,
      git_ref: version.sha,
      content_markdown: draft.draft_content_temp,
      revision
    };
    if (body.submit_for_review) {
      if (!this.fast) {
        this.changes.status = "REVIEWING";
        this.changes.auto_review = { status: "queued", source: "author_publish", request_id: TASK };
      } else {
        this.changes.revision = revision + 1;
        this.changes.status = "USER_REVIEW";
        this.changes.latest_review = {
          ...report,
          id: OTHER,
          reviewed_git_ref: version.sha,
          reviewed_chapter_revision: revision,
          reviewed_rule_id: body.review_rule_id,
          reviewed_rule_revision: body.review_rule_revision
        };
      }
    }
    this.draft = { ...draftSamples.absent, draft_revision: body.draft_revision + 1 };
    const response = { ...version, message: body.commit_message };
    this.results.set(identity.idempotencyKey, response);
    return response;
  }
  versionRead(): VersionRead {
    const { chapter, metadata, draft } = this.snapshot();
    return { chapter: metadata, content: chapter, draft, current: () => this.available };
  }
  readRule: PublishPorts["readRule"] = () => Promise.resolve();
  reply: PublishPorts["send"] = (operation) => Promise.resolve(this.commitPublish(operation));
  refresh: PublishPorts["refresh"] = () => Promise.resolve(this.versionRead());
  readonly publish: PublishPorts = {
    readRule: (seen, signal) => {
      this.ruleReads++;
      return this.readRule(seen, signal);
    },
    basis: () => ({ operation: "publish", currentRule: this.rule, latestReport: this.changes.latest_review }),
    send: (operation, signal, guard) => {
      this.commands.push(operation);
      return this.reply(operation, signal, guard);
    },
    refresh: (receipt, signal) => {
      this.refreshes++;
      return this.refresh(receipt, signal);
    },
    retire: (operation) => {
      this.retired.push(operation);
    }
  };
  get controller(): PublishController {
    if (!this.sync) throw new Error("没有编辑器");
    this.#controller ??= new PublishController(
      this.sync,
      (state) => {
        this.states.push(state.kind);
      },
      this.publish
    );
    return this.#controller;
  }
  async propose(): Promise<PublishProposal> {
    await this.controller.request(this.state);
    const state = this.controller.state;
    if (state.kind !== "confirming") throw new Error("保存版本弹窗不可用");
    return state;
  }
  async save(submit = false, note = "改动"): Promise<PublishState> {
    await this.controller.confirm(await this.propose(), note, submit);
    return this.controller.state;
  }
  get unknown(): Extract<PublishState, { kind: "unknown" }> {
    const state = this.controller.state;
    if (state.kind !== "unknown") throw new Error("没有待核对的保存");
    return state;
  }
  get unread(): Extract<PublishState, { kind: "read_failed" }> {
    const state = this.controller.state;
    if (state.kind !== "read_failed") throw new Error("没有待重读的版本");
    return state;
  }
  override close(): void {
    this.#controller?.dispose();
    super.close();
  }
}
