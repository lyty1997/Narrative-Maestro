/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：为丢弃命令保留独立的首次请求、幂等回放与服务端读取。
 */

import type { DraftDiscardResponse } from "@narrative-maestro/shared";
import { DiscardController, type DiscardState } from "../../apps/web/src/features/editor/discard.ts";
import type { DiscardOperation, sendDiscard } from "../../apps/web/src/features/editor/discard-api.ts";
import { draftSamples } from "./draft-fixture.ts";
import { denied, DraftFixture } from "./draft-sync.ts";

export class DiscardFixture extends DraftFixture {
  readonly commands: DiscardOperation[] = [];
  readonly states: DiscardState["kind"][] = [];
  readonly results = new Map<string, DraftDiscardResponse>();
  #controller: DiscardController | undefined;

  commitDiscard(op: DiscardOperation): DraftDiscardResponse {
    const key = op.identity.idempotencyKey;
    const existing = this.results.get(key);
    if (existing) return existing;
    if (this.draft.draft_revision !== op.body.draft_revision) throw denied();
    const discarded = this.draft.has_unpublished_draft;
    this.draft = { ...draftSamples.absent, draft_revision: this.draft.draft_revision + Number(discarded) };
    const result: DraftDiscardResponse = {
      chapter_id: this.draft.chapter_id,
      discarded,
      draft_revision: this.draft.draft_revision,
      has_unpublished_draft: false
    };
    this.results.set(key, result);
    return result;
  }

  reply: typeof sendDiscard = (op) => Promise.resolve(this.commitDiscard(op));
  readonly send: typeof sendDiscard = (op, signal, guard) => {
    this.commands.push(op);
    return this.reply(op, signal, guard);
  };

  get controller(): DiscardController {
    if (!this.sync) throw new Error("没有编辑器");
    this.#controller ??= new DiscardController(
      this.sync,
      (state) => {
        this.states.push(state.kind);
      },
      this.send
    );
    return this.#controller;
  }
  get confirmation(): Extract<DiscardState, { kind: "confirming" }> {
    this.controller.request(this.state);
    const state = this.controller.state;
    if (state.kind !== "confirming") throw new Error("丢弃确认不可用");
    return state;
  }
  get unknown(): Extract<DiscardState, { kind: "unknown" }> {
    const state = this.controller.state;
    if (state.kind !== "unknown") throw new Error("没有待对账操作");
    return state;
  }
  override close(): void {
    this.#controller?.dispose();
    super.close();
  }
}
