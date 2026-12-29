/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：在本轮隔离租户内核验分享终态和创作结果，只对乙的新书短时持有真实租约或行锁。
 */
import { setTimeout as delay } from "node:timers/promises";
import postgres from "postgres";
import { z } from "zod";
import { createValkeyClient } from "../../packages/core/src/adapters/valkey/client.ts";
import { createChapterStreamLeaseService } from "../../packages/core/src/services/chapter-stream-lease.ts";
import { creativeTitle, type Dataset } from "./fixture.ts";
import { guard } from "./lab.ts";
import type { Wire } from "./live-link.ts";

type Actor = Dataset["b"];
type Identity = Pick<Actor, "tenant" | "account">;
type Tx = postgres.TransactionSql;

async function scoped(url: string, actor: Identity, task: (tx: Tx) => Promise<void>, hold = false) {
  const sql = postgres(url, { max: 1, connect_timeout: 5, onnotice: () => undefined });
  try {
    await sql.begin(hold ? "read write" : "isolation level repeatable read read only", async (tx) => {
      await tx`select set_config('app.tenant_id',${actor.tenant},true),set_config('app.user_id',${actor.account},true)`;
      await task(tx);
    });
  } finally {
    await sql.end({ timeout: 2 });
  }
}

type Progress = (stage: string) => void;
type Steps = Pick<Wire, "send" | "ack">;

// 预览最多等 12 秒，锁内完整帧预算须短于 22 秒的 PG 空闲保护和 30 秒的 Valkey 租约。
const frameMs = 15000;

export async function pauseRound(
  url: string,
  cache: string,
  run: string,
  user: Actor,
  wire: Steps,
  stop: () => Promise<void>,
  progress: Progress
) {
  progress("create");
  wire.send("creative");
  await wire.ack("lock");
  const target = await newDraft(url, user, run);
  progress("lease");
  await withWriterLease(cache, user, target, async () => {
    wire.send("locked");
    await wire.ack("rejected", frameMs);
  });
  wire.send("released");
  progress("pause");
  await wire.ack("pause");
  await duringPreview(
    url,
    user,
    target,
    async () => {
      wire.send("held");
      await wire.ack("preview", frameMs);
    },
    stop
  );
  return target;
}

export async function resumeRound(url: string, user: Actor, target: Draft, wire: Steps, progress: Progress) {
  progress("pause-readback");
  await verifyWriter(url, user, target, false);
  wire.send("paused");
  await wire.ack("interrupt");
  progress("stream");
  await duringPreview(url, user, target, async () => {
    wire.send("held");
    await wire.ack("interrupted", frameMs);
  });
  wire.send("reconcile");
  progress("versions");
  await wire.ack("restored");
  await verifyWriter(url, user, target, true);
}

export async function verifyRevoked(
  url: string,
  actor: Identity & { book: Pick<Actor["book"], "chapter" | "project" | "revision"> }
) {
  const { book } = actor;
  await scoped(url, actor, async (tx) => {
    const grants = await tx`select
       user_id=${actor.account} and tenant_id=${actor.tenant} and project_id=${book.project} and chapter_id=${book.chapter}
       and revoked_at is not null and retired_at is null and period_kind='creation'
       and cardinality(allowed)=0 and not director_chat and cardinality(history_message_ids)=0
       and jsonb_array_length(materials)=1 and materials->0->>'kind'='draft'
       and materials->0->>'id'=${book.chapter} and (materials->0->>'revision')::int=${book.revision} as ended
       from cli_grants`;
    guard(grants.length === 1 && grants[0]?.["ended"] === true);
  });
}

const draft = z.strictObject({ project: z.uuidv7(), chapter: z.uuidv7() });
export type Draft = z.infer<typeof draft>;

// 只从已验证的乙租户反查本轮新书，不接受桌面传来的资源或操作标识。
export async function newDraft(url: string, user: Actor, run: string) {
  guard(user.workspace === "nm-b-" + run);
  let target: Draft | undefined;
  await scoped(url, user, async (tx) => {
    const chapters =
      await tx`select p.id as project,c.id as chapter from projects p join chapters c on c.project_id=p.id
      where p.tenant_id=${user.tenant} and p.id<>${user.book.project} and p.title=${creativeTitle(run)}
        and c.chapter_number=1 and c.status='BACKLOG' and c.git_ref is null
        and c.draft_content_temp is null and c.draft_revision=3`;
    guard(chapters.length === 1);
    target = draft.parse(chapters[0]);
  });
  guard(target);
  return target;
}

export async function withWriterLease(
  cache: string,
  user: Identity,
  target: Draft,
  check: () => Promise<void>
) {
  const silent = () => undefined;
  const client = await createValkeyClient(
    { url: cache },
    { logger: { info: silent, warn: silent, error: silent } }
  );
  try {
    const leases = createChapterStreamLeaseService({ client });
    try {
      const lock = await leases.acquire(user.tenant, target.chapter);
      guard(lock.acquired);
      try {
        await check();
        guard(await leases.isOwner(lock.lease));
      } finally {
        await leases.release(lock.lease);
      }
    } finally {
      await leases.close();
    }
  } finally {
    await client.close();
  }
}

// Director 已为新书创建当月汇总行。只阻止本次 Writer 在输出预览后完成入账，
// 不改汇总、任务、状态或正文。桌面失联时由 PostgreSQL 限时释放行锁。
export async function duringPreview(
  url: string,
  user: Identity,
  target: Draft,
  ready: () => Promise<void>,
  stop?: () => Promise<void>
) {
  await scoped(
    url,
    user,
    async (tx) => {
      await tx`set local lock_timeout='3s'`;
      await tx`set local statement_timeout='4s'`;
      await tx`set local idle_in_transaction_session_timeout='22s'`;
      const rows = await tx`select id from quota_monthly_buckets
      where user_id=${user.account} and project_id=${target.project} for share`;
      guard(rows.length === 1);
      await ready();
      // 预览到达不等于写入已排队。只检查本事务实际阻塞的后端，不读数据库中的语句。
      const until = performance.now() + 2000;
      for (;;) {
        const [waiter] = await tx`select 1 from pg_locks
          where not granted and pg_backend_pid()=any(pg_blocking_pids(pid)) limit 1`;
        guard(performance.now() < until);
        if (waiter) break;
        await delay(25);
      }
      const [current] = await tx`select status,draft_substate,git_ref is null as empty from chapters
       where project_id=${target.project} and id=${target.chapter}`;
      guard(
        current?.["status"] === "DRAFTING" &&
          current["draft_substate"] === "streaming" &&
          current["empty"] === true
      );
      if (stop) {
        await stop();
        // 取消发起后显式证明仍在原事务中。连接丢失或保护超时不能当作受控解锁。
        await tx`select 1`;
      }
    },
    true
  );
}

export function checkChapter(row: Record<string, unknown> | undefined, restored: boolean) {
  guard(row?.["attempts"] === 0 && row["submissions"] === 0);
  guard(
    row["versions"] === (restored ? 3 : 0) &&
      row["published"] === restored &&
      row["generated"] === Number(restored) &&
      row["decisions"] === Number(restored)
  );
  if (restored) guard(row["status"] === "APPROVED" && row["draft_substate"] === "done");
  else
    guard(
      row["status"] === "DRAFTING" &&
        row["draft_substate"] === "paused" &&
        Number(row["draft_revision"]) === 3
    );
}

export async function verifyWriter(url: string, user: Identity, target: Draft, restored: boolean) {
  await scoped(url, user, async (tx) => {
    const { project, chapter } = target;
    const [row] = await tx`select status,draft_substate,draft_revision,git_ref is not null as published,
       (select count(*)::int from chapter_versions where chapter_id=${chapter}) as versions,
       (select count(*)::int from chapter_decisions where chapter_id=${chapter}) as decisions,
       (select count(*)::int from event_store where project_id=${project} and kind='chapter.generated') as generated,
       (select count(*)::int from llm_gateway_attempts) as attempts,
       (select count(*)::int from cli_contributions) as submissions
       from chapters where id=${chapter} and project_id=${project}`;
    checkChapter(row, restored);
    const records =
      await tx`select task_kind,task_id,project_id=${project} and user_id=${user.account} and provider='mock_writer'
       and status='succeeded' and cost_microunits=0 and not is_byok as simulated from llm_usage_events`;
    guard(
      records.every((r) => r["simulated"] === true) &&
        new Set(records.map((r) => z.string().min(1).parse(r["task_id"]))).size === records.length
    );
    const kinds = records.map((r) => z.string().parse(r["task_kind"])).sort();
    const expected = ["director_inspiration", "writer_chapter_draft"];
    if (restored) expected.push("writer_chapter_draft", "chapter_review");
    guard(kinds.join(",") === expected.sort().join(","));
    // 争锁失败、暂停、同号恢复各一条。关闭预览后的结果查询不能另起操作。
    const requests = await tx`select count(*)::int as total,
      count(*) filter(where status='failed_final' and response_status=423 and error_code='chapter.streaming_locked')::int as rejected,
      count(*) filter(where status='failed_final' and response_status=200 and error_code='llm.cancelled')::int as paused,
      count(*) filter(where status='succeeded' and response_status=200 and error_code is null)::int as completed
      from idempotency_keys where user_id=${user.account} and operation_type='chapter.generate'`;
    const result = requests[0];
    guard(
      result?.["total"] === (restored ? 3 : 2) &&
        result["rejected"] === 1 &&
        result["paused"] === 1 &&
        result["completed"] === Number(restored)
    );
  });
}
