/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：把讨论、采纳和原稿对照置于同一编辑期，保持写作和查看互相独立。
 */

"use client";
import * as React from "react";
import { LocalCliContext } from "../cli/local-context.ts";
import { ExternalDrafts } from "./external-drafts.tsx";
import { AdoptionHistory } from "./adoption-history.tsx";
import { DirectorRequests } from "./director-requests.tsx";
import type { DraftSync } from "./draft-sync.ts";
import type { ActiveDraftState } from "./sync-state.ts";
import { adoptionSender } from "./proposal-api.ts";
import { canUndo, synced, type Candidate, type Comparison, type Original } from "./proposal-model.ts";
import { ProposalPreview } from "./proposal-preview.tsx";
import styles from "./draft-proposals.module.css";

interface Props {
  readonly sync: DraftSync;
  readonly state: ActiveDraftState;
  readonly writable: boolean;
  readonly canWrite: () => boolean;
  readonly restoreEmpty: () => void;
}

export function DraftProposals({ sync, state, writable, canWrite, restoreEmpty }: Props): React.ReactNode {
  const localCli = React.useContext(LocalCliContext);
  const [panel, open] = React.useState<"talk" | "external" | "history" | null>(null);
  const [candidate, choose] = React.useState<Candidate | null>(null);
  const [notice, say] = React.useState("");
  function toggle(name: NonNullable<typeof panel>) {
    say("");
    choose(null);
    open(name === panel ? null : name);
  }
  const enabled = writable && synced(state);
  const current = () => enabled && state === sync.getSnapshot() && canWrite() && sync.isProtected();
  async function replace(content: string, preview?: Comparison) {
    if (!current() || (preview && preview.state !== state)) return;
    say("正在核对工作稿…");
    const saved = await sync.replaceSynced(state, content, preview ? adoptionSender(preview) : undefined);
    if (sync.signal.aborted) return;
    if (!saved) {
      say("未能确认这次改动。请先核对工作稿和上次采纳记录。");
      return;
    }
    choose(null);
    open(null);
    say(preview ? "已采用到工作稿。可查看原稿或撤销。" : "已恢复采纳前的工作稿。");
  }
  function undo(entry: Original) {
    if (!current() || !canUndo(state, entry)) return;
    if (entry.origin !== "draft") {
      restoreEmpty();
      return;
    }
    void replace(entry.content);
  }
  return (
    <div className={styles["panel"]}>
      <div className={styles["actions"]}>
        <button
          type="button"
          aria-expanded={panel === "talk"}
          onClick={() => {
            toggle("talk");
          }}
        >
          和 Director 商量
        </button>
        {localCli ? (
          <button
            type="button"
            aria-expanded={panel === "external"}
            onClick={() => {
              toggle("external");
            }}
          >
            外部助手的候选稿
          </button>
        ) : null}
        <button
          type="button"
          aria-expanded={panel === "history"}
          onClick={() => {
            toggle("history");
          }}
        >
          查看上次采纳
        </button>
      </div>
      {notice ? <p role="status">{notice}</p> : null}
      {panel === "talk" || (panel === "external" && localCli) ? (
        <section className={styles["panel"]} aria-label="写作建议">
          {panel === "external" ? (
            <ExternalDrafts state={state} owner={sync.signal} choose={choose} candidate={candidate} />
          ) : (
            <>
              <DirectorRequests
                state={state}
                owner={sync.signal}
                enabled={enabled}
                current={current}
                choose={choose}
              />
              {!enabled ? <p>等当前修改保存后，就能按这份稿子商量。</p> : null}
            </>
          )}
          {candidate ? (
            <ProposalPreview
              key={
                "writing_id" in candidate.ref ? candidate.ref.writing_id : candidate.ref.cli_contribution_id
              }
              state={state}
              candidate={candidate}
              enabled={enabled}
              current={current}
              accept={(checked) => void replace(checked.content, checked)}
              dismiss={() => {
                choose(null);
              }}
            />
          ) : null}
        </section>
      ) : null}
      {panel === "history" ? (
        <AdoptionHistory
          key={state.snapshot.baseline.draft_revision}
          state={state}
          owner={sync.signal}
          enabled={enabled}
          undo={undo}
        />
      ) : null}
    </div>
  );
}
