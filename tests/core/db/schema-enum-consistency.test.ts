/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：验证schema 与领域枚举一致性的核心数据库行为与失败边界。
 */

/**
 * A.05-2 三方枚举一致性：Drizzle pgEnum == forward migration CREATE TYPE == 契约 zod 枚举。
 *
 * migration 0001 第 9 行注释点名要补的「防跨层漂移」测试——任一处枚举增删/改序，本测试即红。
 * 做法：运行时读 migration .sql 正则抽出每个 CREATE TYPE 的取值，与 Drizzle pgEnum.enumValues、
 * shared 契约的 z.enum.options 逐一比对（顺序敏感，因 PG enum 有序、降级/迁移可能依赖序）。
 * 纯文件读取，不连 PG，跑在 CI quality job。
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  ChapterStatusSchema,
  CurrencyCodeSchema,
  DraftSubstateSchema,
  GuidanceLevelSchema,
  InternalReviewConclusionSchema,
  OPERATION_TYPES,
  OperationTypeSchema,
  ProjectStatusSchema
} from "@narrative-maestro/shared";

// 白盒：直接 reach 进 core 内部 schema（schema.ts 不进 core 公共 index，是查询层内部件）。
import {
  chapterStatusEnum,
  conversationMessageRoleEnum,
  currencyCodeEnum,
  draftSubstateEnum,
  guidanceLevelEnum,
  idempotencyStatusEnum,
  llmCallStatusEnum,
  projectStatusEnum,
  quotaScopeEnum,
  reviewConclusionEnum,
  reviewOverallRecommendationEnum,
  tenantRoleEnum
} from "../../../packages/core/src/db/schema.ts";
import { ReviewOverallRecommendationSchema } from "../../../packages/core/src/domain/review-report.ts";

// 从 migration SQL 解析 CREATE TYPE <name> AS ENUM ('a','b',...) → name -> 有序取值。
function parseMigrationEnums(sql: string): Map<string, readonly string[]> {
  const result = new Map<string, readonly string[]>();
  for (const match of sql.matchAll(/CREATE TYPE (\w+) AS ENUM \(([\s\S]*?)\);/g)) {
    const name = match[1];
    const body = match[2];
    if (name === undefined || body === undefined) {
      continue;
    }
    const values = [...body.matchAll(/'([^']*)'/g)]
      .map((v) => v[1])
      .filter((v): v is string => v !== undefined);
    result.set(name, values);
  }
  return result;
}

const migrationsDir = path.join(process.cwd(), "packages/core/migrations");
const MIGRATION_SQL = readdirSync(migrationsDir)
  .filter((file) => file.endsWith(".sql") && !file.endsWith(".down.sql"))
  .sort()
  .map((file) => readFileSync(path.join(migrationsDir, file), "utf8"))
  .join("\n");
const migrationEnums = parseMigrationEnums(MIGRATION_SQL);

// 每个 DB 枚举：migration 类型名 + Drizzle pgEnum 取值 + 契约 zod 枚举取值（无契约对应方的内部枚举为 null）。
const ENUM_CASES = [
  { name: "tenant_role", drizzleValues: tenantRoleEnum.enumValues, contractOptions: null },
  {
    name: "project_status",
    drizzleValues: projectStatusEnum.enumValues,
    contractOptions: ProjectStatusSchema.options
  },
  {
    name: "guidance_level",
    drizzleValues: guidanceLevelEnum.enumValues,
    contractOptions: GuidanceLevelSchema.options
  },
  {
    name: "chapter_status",
    drizzleValues: chapterStatusEnum.enumValues,
    contractOptions: ChapterStatusSchema.options
  },
  {
    name: "draft_substate",
    drizzleValues: draftSubstateEnum.enumValues,
    // DraftSubstateSchema 是 z.enum(...).nullable()，先 unwrap 取内层 enum 的 options。
    contractOptions: DraftSubstateSchema.unwrap().options
  },
  { name: "llm_call_status", drizzleValues: llmCallStatusEnum.enumValues, contractOptions: null },
  { name: "quota_scope", drizzleValues: quotaScopeEnum.enumValues, contractOptions: null },
  {
    name: "currency_code",
    drizzleValues: currencyCodeEnum.enumValues,
    contractOptions: CurrencyCodeSchema.options
  },
  { name: "idempotency_status", drizzleValues: idempotencyStatusEnum.enumValues, contractOptions: null },
  {
    name: "conversation_message_role",
    drizzleValues: conversationMessageRoleEnum.enumValues,
    contractOptions: null
  },
  {
    name: "review_conclusion",
    drizzleValues: reviewConclusionEnum.enumValues,
    contractOptions: InternalReviewConclusionSchema.options
  },
  {
    name: "review_overall_recommendation",
    drizzleValues: reviewOverallRecommendationEnum.enumValues,
    contractOptions: ReviewOverallRecommendationSchema.options
  }
] as const;

describe("schema 枚举三方一致性（Drizzle == migration == 契约）", () => {
  it("全部 forward migrations 解析出所有 Drizzle 业务枚举", () => {
    for (const c of ENUM_CASES) {
      expect(migrationEnums.has(c.name), `migration 缺枚举 ${c.name}`).toBe(true);
    }
  });

  for (const c of ENUM_CASES) {
    it(`${c.name}: Drizzle pgEnum 取值 == migration CREATE TYPE`, () => {
      const migrationValues = migrationEnums.get(c.name);
      expect(migrationValues, `migration 无 ${c.name}`).toBeDefined();
      expect([...c.drizzleValues]).toEqual(migrationValues);
    });

    if (c.contractOptions !== null) {
      it(`${c.name}: 契约 zod 枚举取值 == migration CREATE TYPE`, () => {
        const migrationValues = migrationEnums.get(c.name);
        expect([...c.contractOptions]).toEqual(migrationValues);
      });
    }
  }
});

describe("operation_type shared 语义闭集 ⊂ migration shape 允许集", () => {
  const keyGrammarSource = /idempotency_key\s+~\s+'([^']+)'/.exec(MIGRATION_SQL)?.[1];
  if (keyGrammarSource === undefined) {
    throw new Error("migration 未声明 idempotency_key scope 文法");
  }
  const IDEMPOTENCY_KEY_GRAMMAR = new RegExp(keyGrammarSource);
  const UUID = "00000000-0000-7000-8000-000000000001";

  it("migration 的 text 长度与 key scope 文法放行全部 13 项", () => {
    expect(OPERATION_TYPES).toHaveLength(13);
    for (const operationType of OPERATION_TYPES) {
      expect(operationType.length).toBeGreaterThanOrEqual(1);
      expect(operationType.length).toBeLessThanOrEqual(64);
      expect(`${operationType}:${UUID}`).toMatch(IDEMPOTENCY_KEY_GRAMMAR);
    }
  });

  it("PG shape 可放行未来合法文法，shared semantic allowlist 仍会 fail loud", () => {
    expect(`future.operation:${UUID}`).toMatch(IDEMPOTENCY_KEY_GRAMMAR);
    expect(OperationTypeSchema.safeParse("future.operation").success).toBe(false);
  });
});
