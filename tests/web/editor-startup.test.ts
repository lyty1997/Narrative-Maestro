/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：用完整启动矩阵、真实跨登录凭据、单项版本与时钟变形验证恢复裁决。
 */

import { ChapterResourceSchema, DraftResourceSchema } from "@narrative-maestro/shared";
import { describe, expect, it, vi } from "vitest";
import type { WorkingCopy } from "../../apps/web/src/features/editor/draft-record.ts";
import {
  resolveEditorStartup as resolve,
  type StartupInput
} from "../../apps/web/src/features/editor/startup.ts";
import { draftSamples as d } from "../helpers/draft-fixture.ts";
import { backup, localRead, official, pending, startup } from "../helpers/editor-startup.ts";
import { copies, input, LocalEnvironment, partition, take } from "../helpers/local-drafts.ts";
import { EVENT, OTHER, SHA } from "../helpers/writer-fixture.ts";

const synced = { ...pending, sync_status: "synced_to_l2", content: d.known.draft_content_temp } as const;
const failed = { ...pending, sync_status: "sync_failed" } as const;
const next = { revision: 8, git_ref: "b".repeat(40) };
const accepted = { revision: 8, status: "APPROVED" } as const;
const deny = { kind: "read_only", reason: "denied" };
const noLock = { kind: "read_only", reason: "lock" };
const confirm = { kind: "needs_confirmation" };

function outcome(value: StartupInput): unknown {
  const result = resolve(value);
  if (!("snapshot" in result)) return result;
  const { snapshot, ...decision } = result;
  return { ...decision, baseline: snapshot.baseline, textIssue: snapshot.textIssue };
}

describe("#209 恢复矩阵", () => {
  it.each([d.absent, d.known])("暂停状态不能证明直写已安全结束，不能开空稿或接续已有稿 %#", (draft) => {
    const read = startup(localRead(), draft, {
      status: "DRAFTING",
      draft_substate: "paused",
      git_ref: draft.has_unpublished_draft ? SHA : null
    });
    expect(resolve(read)).toEqual({ kind: "read_only", reason: "status" });
  });

  for (const committed of [null, backup]) {
    for (const draft of [d.known, d.absent, d.empty]) {
      const cloud = draft.draft_content_temp;
      const label = [
        committed ? "有备份" : "无备份",
        cloud === null ? "无稿" : cloud === "" ? "空稿" : "有稿"
      ].join(" ");
      it.each([
        [null, cloud === null ? "load_l3" : "load_l2", cloud === null ? "l3" : "l2", cloud ?? official],
        [pending, "restore_local", "l1", pending.content],
        [failed, "restore_local", "l1", failed.content],
        [{ ...synced, content: cloud ?? "" }, cloud === null ? "conflict" : "load_l2", "l2", cloud]
      ] as const)(label + " 工作副本 %#", (working, kind, source, content) => {
        const local = localRead(working, committed);
        const value = startup(local, draft);
        expect(ChapterResourceSchema.safeParse(value.chapter).success).toBe(true);
        expect(DraftResourceSchema.safeParse(draft).success).toBe(true);
        const result = resolve(value);
        expect(result.kind).toBe(kind);
        if (!("snapshot" in result)) throw new Error("必须交付已核实的快照");
        expect(result.snapshot.local).toBe(local);
        expect(result.snapshot).toMatchObject({
          scope: partition,
          baseline: { chapter_revision: 7, base_git_ref: SHA, draft_revision: 4 },
          published: official,
          draft,
          textIssue: null,
          localIssue: null
        });
        if (kind === "conflict") expect(result).toMatchObject({ reason: "missing" });
        else expect(result).toMatchObject({ source, content });
      });
    }
  }

  it("L1 和 L3 的空串同样是有效的精确正文", () => {
    expect(resolve(startup(localRead({ ...pending, content: "" })))).toMatchObject({
      kind: "restore_local",
      content: ""
    });
    expect(resolve(startup(localRead(), d.absent, { content_markdown: "" }))).toMatchObject({
      kind: "load_l3",
      content: ""
    });
  });

  it.each([
    ["换行", synced.content.replace("\r\n", "\n")],
    ["尾换行", synced.content.trimEnd()],
    ["规范等价", "e\u0301"]
  ])("同版已同步稿须逐字一致，未同步稿可有不同的%s", (type, content) => {
    const draft = type === "规范等价" ? { ...d.known, draft_content_temp: "é" } : d.known;
    expect(resolve(startup(localRead({ ...synced, content }), draft))).toMatchObject({
      kind: "conflict",
      reason: "different"
    });
    expect(resolve(startup(localRead({ ...failed, content }), draft))).toMatchObject({
      kind: "restore_local",
      content
    });
  });

  it.each([null, backup])("设备无工作稿，备份 %# 不会掩盖 #329 来源", (committed) => {
    const local = localRead(null, committed);
    for (const draft of [d.known, d.unknown, d.empty]) {
      const conflict = resolve(startup(local, draft, next));
      expect(conflict).toMatchObject({
        kind: "conflict",
        reason: draft === d.unknown ? "unknown" : "changed",
        snapshot: {
          baseline: { chapter_revision: 8, base_git_ref: next.git_ref, draft_revision: 4 },
          draft,
          local,
          published: official
        }
      });
      expect(
        resolve(
          startup(local, { ...draft, draft_base_chapter_revision: 8, draft_base_git_ref: next.git_ref }, next)
        )
      ).toMatchObject({ kind: "load_l2", content: draft.draft_content_temp });
    }
  });

  it.each([null, pending, failed, synced])(
    "通过 A 只推进主版本，B 与 A 的备份保留，工作副本 %#",
    (working) => {
      const local = localRead(working, backup);
      const value = startup(local, d.known, accepted);
      const result = resolve(value);
      expect(result).toMatchObject({
        kind: "conflict",
        reason: "changed",
        snapshot: {
          status: "APPROVED",
          published: official,
          baseline: { chapter_revision: 8, base_git_ref: SHA, draft_revision: 4 },
          draft: d.known,
          local
        }
      });
      if (result.kind !== "conflict") throw new Error("缺少冲突快照");
      for (const evidence of [
        result.snapshot,
        result.snapshot.scope,
        result.snapshot.baseline,
        result.snapshot.draft,
        result.snapshot.local,
        result.snapshot.local?.working,
        result.snapshot.local?.backup
      ])
        expect(Object.isFrozen(evidence)).toBe(true);
      expect(result.snapshot.draft).not.toBe(value.draft);
      expect(result.snapshot.local).toBe(local);
    }
  );

  it("已知未发布与来源未知分开处理，两种引用变化均冲突，未发布不能伪造空正文", () => {
    const notPublished = { git_ref: null };
    const local = localRead();
    expect(resolve(startup(local, d.unpublished, notPublished))).toMatchObject({
      kind: "load_l2",
      snapshot: { published: null }
    });
    expect(resolve(startup(local, d.unknown, notPublished))).toMatchObject({
      kind: "conflict",
      reason: "unknown"
    });
    expect(resolve(startup(local, d.known, notPublished))).toMatchObject({
      kind: "conflict",
      reason: "changed"
    });
    expect(resolve(startup(local, d.unpublished))).toMatchObject({ kind: "conflict", reason: "changed" });
    expect(resolve(startup(local, d.absent, notPublished))).toEqual({
      kind: "read_only",
      reason: "unpublished"
    });
    expect(
      resolve(startup(localRead({ ...pending, base_git_ref: null }), d.unpublished, notPublished))
    ).toMatchObject({ kind: "restore_local" });
    expect(resolve(startup(localRead(pending), d.unpublished, notPublished))).toMatchObject({
      kind: "conflict",
      reason: "local_basis"
    });
  });
});

describe("#209 只交付已授权的一致读取", () => {
  const value = startup(localRead(pending, backup));
  it.each(["tenantId", "userId", "projectId", "chapterId"] as const)(
    "%s 不同，外部确认不能泄露任何正文",
    (field) => {
      const changed = { ...partition, [field]: EVENT };
      const purported = { ...value, confirmed: true };
      expect(resolve({ ...purported, identity: changed })).toEqual(deny);
      expect(resolve({ ...purported, scope: changed })).toEqual(deny);
      expect(resolve({ ...purported, local: { ...localRead(pending), scope: changed } })).toEqual(deny);
    }
  );
  it("身份与权限优先于独占资格，独占资格优先于确认，确认独立于版本", () => {
    const previous = { ...partition, authEpoch: OTHER };
    const state = { ...startup(localRead(synced), d.unknown), confirmed: true };
    const another = { ...state, identity: previous, scope: previous };
    expect(resolve({ ...state, identity: null, exclusive: false })).toEqual(deny);
    expect(resolve({ ...state, authorised: false, exclusive: false })).toEqual(deny);
    expect(resolve({ ...state, identity: previous })).toEqual(deny);
    expect(resolve({ ...another, exclusive: false })).toEqual(noLock);
    expect(resolve(another)).toEqual(confirm);
    expect(resolve({ ...state, local: { kind: "needs_confirmation" } })).toEqual(confirm);
    expect(resolve(state)).toMatchObject({ kind: "conflict", reason: "unknown" });
  });
  it.each([pending.sync_status, failed.sync_status, synced.sync_status])(
    "真实存储跨登录 %s 只有本人确认原记录才能复核，零额外读取和写入",
    async (status) => {
      const env = new LocalEnvironment();
      const first = env.store();
      const lease = await take(first.lock);
      const sent = copies(
        first.checkpoint(lease, {
          expected: copies(first.read()),
          input: {
            ...input,
            content: d.known.draft_content_temp,
            draft_revision: status === "synced_to_l2" ? 3 : 4
          }
        })
      );
      const issued =
        status === "pending_save"
          ? sent
          : copies(first.sync(lease, sent, status === "sync_failed" ? null : input));
      lease.release();
      await Promise.resolve();
      const again = env.store({ authEpoch: EVENT });
      const scope = again.lock.scope;
      const nextLease = await take(again.lock);
      try {
        const notice = again.read();
        if (notice.kind !== "needs_confirmation") throw new Error("缺少恢复确认");
        const authorised = { ...startup(notice), identity: scope, scope };
        expect(resolve(authorised)).toEqual(confirm);
        expect(resolve({ ...authorised, local: issued })).toEqual(confirm);
        expect(resolve({ ...authorised, local: again.confirm(nextLease, { ...notice }) })).toEqual(deny);
        const raw = env.raw.get(first.key);
        const approved = copies(again.confirm(nextLease, notice));
        const reads = env.reads.length;
        const writes = env.writes.length;
        expect(approved.scope.authEpoch).toBe(EVENT);
        expect(approved.working?.auth_epoch).toBe(partition.authEpoch);
        expect(resolve({ ...authorised, local: approved }).kind).toBe(
          status === "synced_to_l2" ? "load_l2" : "restore_local"
        );
        expect(resolve({ ...startup(approved, d.known, accepted), identity: scope, scope })).toMatchObject({
          kind: "conflict",
          reason: "changed"
        });
        expect(resolve({ ...authorised, local: approved, exclusive: false })).toEqual(noLock);
        expect(resolve({ ...authorised, local: approved, authorised: false })).toEqual(deny);
        expect(env.reads).toHaveLength(reads);
        expect(env.writes).toHaveLength(writes);
        expect(env.raw.get(first.key)).toBe(raw);
      } finally {
        nextLease.release();
      }
    }
  );

  it("另一页没有编辑权，遇到交接中的草稿也只读", () => {
    expect(resolve({ ...value, exclusive: false, draft: d.current })).toEqual(noLock);
  });

  it("已退出可编辑状态时不提供跨登录检查入口", () => {
    const invalid = startup({ kind: "needs_confirmation" }, d.known, {
      status: "DRAFTING",
      draft_substate: "streaming"
    });
    expect(resolve(invalid)).toEqual({ kind: "read_only", reason: "status" });
  });
  it("确认前章节身份或状态交接时，先重读且不交付入口", () => {
    const value = startup({ kind: "needs_confirmation" });
    expect(resolve({ ...value, metadata: { ...value.metadata, status: "APPROVED" } })).toEqual({
      kind: "reread"
    });
    expect(resolve({ ...value, chapter: { ...value.chapter, project_id: EVENT } })).toEqual({
      kind: "reread"
    });
  });

  it("仅在能核实本地和云端均无稿时新开，真实空稿和没有读到本地副本是另外两种情况", () => {
    const blank = { status: "BACKLOG" as const, git_ref: null };
    expect(resolve(startup(localRead(), d.absent, blank))).toMatchObject({
      kind: "blank",
      source: "blank",
      content: "",
      snapshot: { published: null }
    });
    expect(resolve(startup(localRead(), { ...d.unpublished, draft_content_temp: "" }, blank))).toMatchObject({
      kind: "load_l2",
      content: ""
    });
    expect(resolve(startup(localRead({ ...pending, base_git_ref: null }), d.absent, blank))).toMatchObject({
      kind: "restore_local",
      content: pending.content
    });
    expect(resolve(startup({ kind: "failure", reason: "storage" }, d.absent, blank))).toMatchObject({
      kind: "read_only"
    });
    expect(resolve(startup({ kind: "needs_confirmation" }, d.absent, blank))).toMatchObject({
      kind: "needs_confirmation"
    });
  });
  it.each(["DRAFTING", "BACKLOG"] as const)("章节 %s 停止恢复", (status) => {
    expect(resolve(startup(localRead(pending), d.known, { status }))).toEqual({
      kind: "read_only",
      reason: "status"
    });
  });
  it.each([
    ["denied", deny],
    ["foreign", deny],
    ["lock", noLock],
    ["changed", { kind: "reread" }],
    ["invalid", { kind: "corrupt_local" }],
    ["corrupt", { kind: "corrupt_local" }],
    ["serialization", { kind: "corrupt_local" }]
  ] as const)("无法信任的输入 %s 不透露本地字节", (reason, expected) => {
    const local = { kind: "failure" as const, reason, raw: "损坏的本地记录" };
    expect(resolve(startup(local))).toEqual(expected);
    expect(resolve({ ...startup(local), authorised: false })).toEqual(deny);
  });
  it.each(["storage", "security", "quota"] as const)(
    "本地 %s 故障必须显式降级并保留 L2 基线保护",
    (reason) => {
      const local = { kind: "failure" as const, reason };
      expect(resolve(startup(local))).toMatchObject({
        kind: "load_l2",
        snapshot: { local: null, localIssue: reason }
      });
      expect(resolve(startup(local, d.known, accepted))).toMatchObject({
        kind: "conflict",
        reason: "changed"
      });
    }
  );
  it("损坏的原件保持不动，云端来源失配仍提示冲突", () => {
    const env = new LocalEnvironment();
    const store = env.store();
    env.raw.set(store.key, "{损坏字节");
    const broken = store.read();
    expect(resolve(startup(broken))).toEqual({ kind: "corrupt_local" });
    const conflict = resolve(startup(broken, d.unknown));
    expect(conflict).toMatchObject({
      kind: "conflict",
      reason: "unknown",
      snapshot: { local: null, localIssue: "corrupt" }
    });
    expect(JSON.stringify(conflict)).not.toContain("损坏字节");
    expect(env.raw.get(store.key)).toBe("{损坏字节");
    expect(env.writes).toEqual([]);
  });
  it.each([
    { id: EVENT },
    { project_id: EVENT },
    { status: "APPROVED" },
    { git_ref: next.git_ref },
    { revision: 8 },
    { draft_revision: 5 },
    { has_unpublished_draft: false }
  ] as const)("主版本相同也核对两种章节读取，错配 %# 不拼接", (change) => {
    for (const side of ["metadata", "chapter"] as const)
      expect(resolve({ ...value, [side]: { ...value[side], ...change } })).toEqual({ kind: "reread" });
  });
  it("缺少正文、错误章节或晚到草稿只要求重读", () => {
    expect(resolve({ ...value, chapter: value.metadata })).toEqual({ kind: "reread" });
    for (const draft of [d.current, d.absent, { ...d.known, chapter_id: EVENT }])
      expect(resolve({ ...value, draft })).toEqual({ kind: "reread" });
  });
});

describe("#209 变形与确定性", () => {
  const changes: Partial<WorkingCopy>[] = [
    { chapter_revision: 6 },
    { chapter_revision: 8 },
    { base_git_ref: next.git_ref },
    { base_git_ref: null },
    { draft_revision: 3 },
    { draft_revision: 5 }
  ];
  for (const working of [pending, failed, synced]) {
    it.each(changes)(working.sync_status + " 仅改一项版本 %# 即停止自动处理", (change) => {
      const direct = resolve(startup(localRead(working, backup)));
      expect(direct.kind).toBe(working === synced ? "load_l2" : "restore_local");
      const local = localRead({ ...working, ...change }, backup);
      expect(resolve(startup(local))).toMatchObject({
        kind: "conflict",
        reason: "local_basis",
        snapshot: { local }
      });
    });
  }

  it("固定输入逐字确定，无时钟、网络或存储依赖，显示时间不影响结果", () => {
    const fail = (): never => {
      throw new Error("不应读取外部状态");
    };
    const clock = vi.spyOn(Date, "now").mockImplementation(fail);
    vi.stubGlobal("fetch", fail);
    const observations: unknown[] = [];
    try {
      for (const draft of [d.known, d.unknown, d.empty, d.absent]) {
        for (const working of [pending, failed, synced, { ...pending, draft_revision: 5 }, null]) {
          const value = startup(localRead(working, backup), draft);
          const before = JSON.stringify(value);
          const decision = outcome(value);
          const bytes = JSON.stringify(resolve(value));
          observations.push(decision);
          for (const now of [0, 100, 200_000, 1_900_000_000_000]) {
            const stamp = new Date(now).toISOString();
            const alternate = {
              ...value,
              chapter: { ...value.chapter, updated_at: stamp, draft_updated_at: stamp },
              metadata: { ...value.metadata, created_at: stamp },
              draft: draft.has_unpublished_draft
                ? { ...draft, draft_updated_at: new Date(now + 1).toISOString() }
                : draft,
              local: localRead(working && { ...working, last_local_save_at: now, last_synced_at: now + 5 }, {
                ...backup,
                last_local_save_at: now + 3,
                last_synced_at: now + 8
              })
            };
            expect(outcome(alternate)).toEqual(decision);
            expect(JSON.stringify(resolve(value))).toBe(bytes);
          }
          expect(JSON.stringify(value)).toBe(before);
        }
      }
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
    }
    expect(observations).toHaveLength(20);
  });

  it.each(["l1", "l2", "l3"] as const)("D7 %s 按码点检查并保留超限原文", (source) => {
    for (const count of [500_000, 500_001, 1_000_000]) {
      const content = "𠮷".repeat(count);
      const local = localRead(source === "l1" ? { ...pending, content } : null);
      const draft = source === "l2" ? { ...d.known, draft_content_temp: content } : d.absent;
      const result = resolve(startup(local, draft, source === "l3" ? { content_markdown: content } : {}));
      expect(result).toMatchObject({ source, content });
      if (count === 500_000) expect(result.kind).not.toBe("read_only");
      else {
        expect(result).toMatchObject({ kind: "read_only", reason: "text" });
        if (!("snapshot" in result)) throw new Error("缺少超限原稿");
        expect(result.snapshot.textIssue).toContain("50 万个字符");
      }
    }
  });
  it.each(["a\u0000b", "\ud834", "\udc00"])("读取格式允许但草稿不能写入的原文保留只读 %#", (content) => {
    const value = startup(localRead(), d.absent, { content_markdown: content });
    expect(ChapterResourceSchema.safeParse(value.chapter).success).toBe(true);
    expect(resolve(value)).toMatchObject({
      kind: "read_only",
      reason: "text",
      content,
      snapshot: { published: content, textIssue: "正文含有不能保存的字符。" }
    });
  });

  it("恢复较短稿不绕开超限，独立发布备份不限制编辑", () => {
    const content = "e\u0301".repeat(250_001);
    expect(resolve(startup(localRead(pending), { ...d.known, draft_content_temp: content }))).toMatchObject({
      kind: "read_only",
      reason: "text"
    });
    expect(resolve(startup(localRead(), d.empty, { content_markdown: content }))).toMatchObject({
      kind: "read_only",
      reason: "text"
    });
    expect(resolve(startup(localRead(pending, { ...backup, content }))).kind).toBe("restore_local");
  });
});
