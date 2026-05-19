import type { ChapterCreateInput, ChapterRecord, ChapterRepository } from "./chapters.ts";
import type { ProjectCreateInput, ProjectRecord, ProjectRepository } from "./projects.ts";
import type { TenantDirectory, TenantMemberRecord, TenantRecord, UserRecord } from "./tenant.ts";
import {
  chapterId,
  createUuidV7,
  projectId,
  quotaBucketId,
  tenantId,
  usageEventId,
  userId,
  type ChapterId,
  type ProjectId,
  type QuotaScope,
  type TenantContext,
  type TenantId,
  type UserId
} from "./types.ts";
import type {
  LlmUsageEventInput,
  LlmUsageEventRecord,
  QuotaMonthlyBucketRecord,
  UsageLedger
} from "./usage.ts";
import { toPeriodMonth } from "./usage.ts";

const DEFAULT_PROJECT_COST_LIMIT_MICROUNITS = 30_000_000n;

// 复制一份 Date，避免测试或调用方持有同一个 Date 对象后再原地修改。
function now(clock: () => Date): Date {
  return new Date(clock().getTime());
}

function newId(clock: () => Date): string {
  return createUuidV7(clock().getTime());
}

// quota_monthly_buckets 是“聚合缓存”，不是计量真相源。
// 这个 key 把用户级 bucket 和项目级 bucket 分开，类似内核统计里按 cgroup / process 分桶累计。
function bucketKey(input: {
  readonly tenantId: TenantId;
  readonly userId: UserId;
  readonly scope: QuotaScope;
  readonly periodMonth: string;
  readonly projectId: ProjectId | null;
}): string {
  return [input.tenantId, input.userId, input.scope, input.periodMonth, input.projectId ?? "user"].join(":");
}

// 这是 M1 的业务内核模拟器，不是最终数据库实现。
// 它用 Map/Array 在内存里复刻 PostgreSQL Repository 应该遵守的规则：
// 1. 所有业务对象必须带 tenantId；
// 2. 任何查询都必须拿 TenantContext 过滤；
// 3. LLM usage event 只能追加，bucket 只是可重算缓存。
export class InMemoryBusinessStore
  implements TenantDirectory, ProjectRepository, ChapterRepository, UsageLedger
{
  readonly #users = new Map<UserId, UserRecord>();
  readonly #tenants = new Map<TenantId, TenantRecord>();
  readonly #tenantMembers = new Map<string, TenantMemberRecord>();
  readonly #projects = new Map<ProjectId, ProjectRecord>();
  readonly #chapters = new Map<string, ChapterRecord>();
  readonly #usageEvents: LlmUsageEventRecord[] = [];
  readonly #quotaBuckets = new Map<string, QuotaMonthlyBucketRecord>();
  readonly #clock: () => Date;

  // 测试开关：模拟“LLM 已返回，但记账写库失败”的场景。
  // 这个场景必须让上层调用失败，否则系统会出现“资源消耗了但没有账”的审计黑洞。
  failNextUsageAppend = false;

  constructor(clock: () => Date = () => new Date()) {
    this.#clock = clock;
  }

  createUser(input: {
    readonly email: string;
    readonly name?: string | null;
    readonly timezone?: string;
  }): UserRecord {
    // 真实登录注册交给 NextAuth / Auth.js；这里保留用户表写入能力，
    // 是为了让业务层可以稳定拿到 userId 并建立默认 tenant。
    const email = input.email.trim().toLowerCase();
    if (email.length === 0) {
      throw new Error("email must not be empty");
    }
    const duplicate = [...this.#users.values()].find((record) => record.email === email);
    if (duplicate !== undefined) {
      throw new Error("email already exists");
    }
    const createdAt = now(this.#clock);
    const record: UserRecord = {
      id: userId(newId(this.#clock)),
      email,
      name: input.name ?? null,
      timezone: input.timezone ?? "Asia/Shanghai",
      createdAt,
      updatedAt: createdAt
    };
    this.#users.set(record.id, record);
    return record;
  }

  ensureDefaultTenantForUser(id: UserId): TenantContext {
    // Phase 1 是“一用户一租户”。首次登录后自动创建默认 tenant，
    // 类似 OS 为新用户准备 home namespace，后续所有作品/章节都挂在这个 namespace 下。
    const existing = this.getTenantForUser(id);
    if (existing !== null) {
      return existing;
    }
    const user = this.#users.get(id);
    if (user === undefined) {
      throw new Error("user not found");
    }
    const createdAt = now(this.#clock);
    const tenant: TenantRecord = {
      id: tenantId(newId(this.#clock)),
      name: `${user.email} default tenant`,
      ownerUserId: id,
      plan: "free",
      createdAt
    };
    const member: TenantMemberRecord = {
      tenantId: tenant.id,
      userId: id,
      role: "owner",
      joinedAt: createdAt
    };
    this.#tenants.set(tenant.id, tenant);
    this.#tenantMembers.set(`${tenant.id}:${id}`, member);
    return { tenantId: tenant.id, userId: id };
  }

  getTenantForUser(id: UserId): TenantContext | null {
    const member = [...this.#tenantMembers.values()].find((entry) => entry.userId === id);
    if (member === undefined) {
      return null;
    }
    return { tenantId: member.tenantId, userId: id };
  }

  createProject(ctx: TenantContext, input: ProjectCreateInput): ProjectRecord {
    // 每个业务写操作先校验 ctx 是否真属于该 tenant。
    // 后续换成 PostgreSQL 时，这一层校验会和 RLS 形成“双保险”。
    this.#assertTenantMember(ctx);
    const title = input.title.trim();
    if (title.length === 0) {
      throw new Error("project title must not be empty");
    }
    const duplicate = [...this.#projects.values()].find(
      (project) => project.tenantId === ctx.tenantId && project.title === title
    );
    if (duplicate !== undefined) {
      throw new Error("project title already exists in tenant");
    }
    const createdAt = now(this.#clock);
    const record: ProjectRecord = {
      id: projectId(newId(this.#clock)),
      tenantId: ctx.tenantId,
      title,
      status: "INSPIRATION",
      guidanceLevel: input.guidanceLevel,
      autoAdvance: input.autoAdvance,
      monthlyCostLimitMicrounits: DEFAULT_PROJECT_COST_LIMIT_MICROUNITS,
      currency: "CNY",
      createdAt,
      updatedAt: createdAt
    };
    this.#projects.set(record.id, record);
    return record;
  }

  getProject(ctx: TenantContext, id: ProjectId): ProjectRecord | null {
    this.#assertTenantMember(ctx);
    const record = this.#projects.get(id);
    // 跨租户读取返回 null，而不是泄露“这个 id 存在但你不能看”。
    // 这和很多内核对象查询的安全习惯类似：权限不够时不暴露对象存在性。
    if (record?.tenantId !== ctx.tenantId) {
      return null;
    }
    return record;
  }

  listProjects(ctx: TenantContext): readonly ProjectRecord[] {
    this.#assertTenantMember(ctx);
    return [...this.#projects.values()].filter((project) => project.tenantId === ctx.tenantId);
  }

  createChapter(ctx: TenantContext, input: ChapterCreateInput): ChapterRecord {
    // 章节必须先证明项目属于当前 tenant，不能只靠 projectId 这个裸 ID。
    // 这避免了“拿别人的 projectId 往里塞章节”的跨租户写入。
    const project = this.getProject(ctx, input.projectId);
    if (project === null) {
      throw new Error("project not found in tenant");
    }
    if (!Number.isInteger(input.chapterNumber) || input.chapterNumber <= 0) {
      throw new Error("chapter number must be a positive integer");
    }
    const duplicate = [...this.#chapters.values()].find(
      (chapter) =>
        chapter.tenantId === ctx.tenantId &&
        chapter.projectId === input.projectId &&
        chapter.chapterNumber === input.chapterNumber
    );
    if (duplicate !== undefined) {
      throw new Error("chapter number already exists in project");
    }
    const createdAt = now(this.#clock);
    const record: ChapterRecord = {
      id: chapterId(newId(this.#clock)),
      tenantId: ctx.tenantId,
      projectId: input.projectId,
      chapterNumber: input.chapterNumber,
      title: input.title.trim(),
      status: "BACKLOG",
      draftSubstate: null,
      draftContentTemp: null,
      revision: 1,
      createdAt,
      updatedAt: createdAt
    };
    this.#chapters.set(record.id, record);
    return record;
  }

  getChapter(ctx: TenantContext, id: ChapterId): ChapterRecord | null {
    this.#assertTenantMember(ctx);
    const record = this.#chapters.get(id);
    if (record?.tenantId !== ctx.tenantId) {
      return null;
    }
    return record;
  }

  listChapters(ctx: TenantContext, id: ProjectId): readonly ChapterRecord[] {
    const project = this.getProject(ctx, id);
    if (project === null) {
      return [];
    }
    return [...this.#chapters.values()]
      .filter((chapter) => chapter.tenantId === ctx.tenantId && chapter.projectId === id)
      .toSorted((left, right) => left.chapterNumber - right.chapterNumber);
  }

  appendUsageEvent(ctx: TenantContext, input: LlmUsageEventInput): LlmUsageEventRecord {
    // usage event 是计量 journal：只追加，不修改。
    // 真实 PostgreSQL migration 里也用 trigger 禁止 UPDATE / DELETE。
    this.#assertTenantMember(ctx);
    if (this.failNextUsageAppend) {
      this.failNextUsageAppend = false;
      throw new Error("usage ledger unavailable");
    }
    if (input.projectId !== null) {
      const project = this.getProject(ctx, input.projectId);
      if (project === null) {
        throw new Error("usage project not found in tenant");
      }
    }
    if (input.chapterId !== null) {
      const chapter = this.getChapter(ctx, input.chapterId);
      if (chapter === null) {
        throw new Error("usage chapter not found in tenant");
      }
      if (input.projectId !== null && chapter.projectId !== input.projectId) {
        throw new Error("usage chapter does not belong to project");
      }
    }
    const user = this.#users.get(ctx.userId);
    if (user === undefined) {
      throw new Error("user not found");
    }
    const periodMonth = toPeriodMonth(input.occurredAt, user.timezone);
    const record: LlmUsageEventRecord = {
      id: usageEventId(newId(this.#clock)),
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      projectId: input.projectId,
      chapterId: input.chapterId,
      taskKind: input.taskKind,
      provider: input.provider,
      modelRequested: input.modelRequested,
      modelUsed: input.modelUsed,
      status: input.status,
      usage: input.usage,
      costMicrounits: input.costMicrounits,
      currency: input.currency,
      traceId: input.traceId,
      errorCode: input.errorCode,
      periodMonth,
      occurredAt: input.occurredAt
    };
    this.#usageEvents.push(record);
    // 写完不可变流水后，同步更新月度 bucket。
    // bucket 是为了快速读当前月消耗；如果将来聚合 bug 了，可以丢掉 bucket 从 usageEvents 重放。
    this.#upsertBucket(record, "user", null);
    if (record.projectId !== null) {
      this.#upsertBucket(record, "project", record.projectId);
    }
    return record;
  }

  listUsageEvents(ctx: TenantContext): readonly LlmUsageEventRecord[] {
    this.#assertTenantMember(ctx);
    return this.#usageEvents.filter(
      (event) => event.tenantId === ctx.tenantId && event.userId === ctx.userId
    );
  }

  getMonthlyBucket(
    ctx: TenantContext,
    scope: QuotaScope,
    periodMonth: string,
    projectIdValue?: ProjectId
  ): QuotaMonthlyBucketRecord | null {
    this.#assertTenantMember(ctx);
    const key = bucketKey({
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      scope,
      periodMonth,
      projectId: projectIdValue ?? null
    });
    return this.#quotaBuckets.get(key) ?? null;
  }

  #upsertBucket(event: LlmUsageEventRecord, scope: QuotaScope, projectIdValue: ProjectId | null): void {
    // 这里做的是“缓存累计”，不是财务真相。
    // 真相永远是 append-only 的 llm_usage_events；bucket 可以重算。
    const key = bucketKey({
      tenantId: event.tenantId,
      userId: event.userId,
      scope,
      periodMonth: event.periodMonth,
      projectId: projectIdValue
    });
    const existing = this.#quotaBuckets.get(key);
    const updatedAt = now(this.#clock);
    const next: QuotaMonthlyBucketRecord =
      existing === undefined
        ? {
            id: quotaBucketId(newId(this.#clock)),
            tenantId: event.tenantId,
            userId: event.userId,
            projectId: projectIdValue,
            scope,
            periodMonth: event.periodMonth,
            inputTokensConsumed: event.usage.inputTokens,
            outputTokensConsumed: event.usage.outputTokens,
            cacheHitTokensConsumed: event.usage.cacheHitTokens,
            cacheCreationTokensConsumed: event.usage.cacheCreationTokens,
            costConsumedMicrounits: event.costMicrounits,
            currency: event.currency,
            updatedAt
          }
        : {
            ...existing,
            inputTokensConsumed: existing.inputTokensConsumed + event.usage.inputTokens,
            outputTokensConsumed: existing.outputTokensConsumed + event.usage.outputTokens,
            cacheHitTokensConsumed: existing.cacheHitTokensConsumed + event.usage.cacheHitTokens,
            cacheCreationTokensConsumed:
              existing.cacheCreationTokensConsumed + event.usage.cacheCreationTokens,
            costConsumedMicrounits: existing.costConsumedMicrounits + event.costMicrounits,
            updatedAt
          };
    this.#quotaBuckets.set(key, next);
  }

  #assertTenantMember(ctx: TenantContext): void {
    // 这是内存版的 tenant membership 检查。
    // 上真实数据库后，同一条边界还会由 PostgreSQL RLS 再兜底一次。
    if (!this.#tenantMembers.has(`${ctx.tenantId}:${ctx.userId}`)) {
      throw new Error("tenant context is not a member of tenant");
    }
  }
}
