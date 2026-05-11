import { randomUUID } from "node:crypto";
import type { ChapterCreateInput, ChapterRecord, ChapterRepository } from "./chapters.ts";
import type { ProjectCreateInput, ProjectRecord, ProjectRepository } from "./projects.ts";
import type { TenantDirectory, TenantMemberRecord, TenantRecord, UserRecord } from "./tenant.ts";
import {
  chapterId,
  projectId,
  quotaBucketId,
  tenantId,
  usageEventId,
  userId,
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

function now(clock: () => Date): Date {
  return new Date(clock().getTime());
}

function bucketKey(input: {
  readonly tenantId: TenantId;
  readonly userId: UserId;
  readonly scope: QuotaScope;
  readonly periodMonth: string;
  readonly projectId: ProjectId | null;
}): string {
  return [
    input.tenantId,
    input.userId,
    input.scope,
    input.periodMonth,
    input.projectId ?? "user"
  ].join(":");
}

export class InMemoryBusinessStore implements TenantDirectory, ProjectRepository, ChapterRepository, UsageLedger {
  readonly #users = new Map<UserId, UserRecord>();
  readonly #tenants = new Map<TenantId, TenantRecord>();
  readonly #tenantMembers = new Map<string, TenantMemberRecord>();
  readonly #projects = new Map<ProjectId, ProjectRecord>();
  readonly #chapters = new Map<string, ChapterRecord>();
  readonly #usageEvents: LlmUsageEventRecord[] = [];
  readonly #quotaBuckets = new Map<string, QuotaMonthlyBucketRecord>();
  readonly #clock: () => Date;

  failNextUsageAppend = false;

  constructor(clock: () => Date = () => new Date()) {
    this.#clock = clock;
  }

  createUser(input: {
    readonly email: string;
    readonly name?: string | null;
    readonly timezone?: string;
  }): UserRecord {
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
      id: userId(randomUUID()),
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
      id: tenantId(randomUUID()),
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
      id: projectId(randomUUID()),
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
    if (record === undefined || record.tenantId !== ctx.tenantId) {
      return null;
    }
    return record;
  }

  listProjects(ctx: TenantContext): ReadonlyArray<ProjectRecord> {
    this.#assertTenantMember(ctx);
    return [...this.#projects.values()].filter((project) => project.tenantId === ctx.tenantId);
  }

  createChapter(ctx: TenantContext, input: ChapterCreateInput): ChapterRecord {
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
      id: chapterId(randomUUID()),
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
    if (record === undefined || record.tenantId !== ctx.tenantId) {
      return null;
    }
    return record;
  }

  listChapters(ctx: TenantContext, id: ProjectId): ReadonlyArray<ChapterRecord> {
    const project = this.getProject(ctx, id);
    if (project === null) {
      return [];
    }
    return [...this.#chapters.values()]
      .filter((chapter) => chapter.tenantId === ctx.tenantId && chapter.projectId === id)
      .toSorted((left, right) => left.chapterNumber - right.chapterNumber);
  }

  appendUsageEvent(ctx: TenantContext, input: LlmUsageEventInput): LlmUsageEventRecord {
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
    const user = this.#users.get(ctx.userId);
    if (user === undefined) {
      throw new Error("user not found");
    }
    const periodMonth = toPeriodMonth(input.occurredAt, user.timezone);
    const record: LlmUsageEventRecord = {
      id: usageEventId(randomUUID()),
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
    this.#upsertBucket(record, "user", null);
    if (record.projectId !== null) {
      this.#upsertBucket(record, "project", record.projectId);
    }
    return record;
  }

  listUsageEvents(ctx: TenantContext): ReadonlyArray<LlmUsageEventRecord> {
    this.#assertTenantMember(ctx);
    return this.#usageEvents.filter((event) => event.tenantId === ctx.tenantId && event.userId === ctx.userId);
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
            id: quotaBucketId(randomUUID()),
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
            cacheCreationTokensConsumed: existing.cacheCreationTokensConsumed + event.usage.cacheCreationTokens,
            costConsumedMicrounits: existing.costConsumedMicrounits + event.costMicrounits,
            updatedAt
          };
    this.#quotaBuckets.set(key, next);
  }

  #assertTenantMember(ctx: TenantContext): void {
    if (!this.#tenantMembers.has(`${ctx.tenantId}:${ctx.userId}`)) {
      throw new Error("tenant context is not a member of tenant");
    }
  }
}
