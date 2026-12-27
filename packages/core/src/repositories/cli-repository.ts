/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：分离无租户的配对身份核验与限定作者、作品的授权记录。
 */

import type {
  CliBinding,
  CliExecutor,
  CliGrantPeriod,
  CliGrantState,
  CliKind,
  CliMaterial
} from "@narrative-maestro/shared";
import type { ConversationMessageRecord } from "../domain/records.ts";
import type { CliIdentityReader, CliSessionProof, CliEndPrincipal } from "./cli-pair.ts";
import type { CliRenewalRepository } from "./cli-renewal.ts";
export type { CliIdentityReader };
import type { PageQuery, Page } from "../context.ts";

export interface CliTarget {
  readonly revision: number;
  readonly gitRef: string | null;
  readonly draftRevision: number;
  readonly hasDraft: boolean;
}
export interface CliGrantInput {
  readonly period?: CliGrantPeriod;
  readonly projectId: string;
  readonly chapterId: string | null;
  readonly directorChat?: true;
  readonly historyMessageIds?: readonly string[];
  readonly pairCode: string;
  readonly pairSessionId?: string;
  readonly shared?: true;
  readonly expectedGrantId?: string | null;
  readonly question: string;
  readonly materials: readonly CliMaterial[];
  readonly allow: readonly CliKind[];
}
export interface CliGrantInsert extends CliGrantInput {
  readonly id: string;
  readonly sessionDigest: string;
  readonly basisId: string;
  readonly target: CliTarget | null;
}

export interface CliGrantRecord extends CliGrantInsert {
  readonly periodKind?: "creation";
  readonly state: CliGrantState;
  readonly binding?: CliBinding | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly title: string;
}

export interface CliContributionInput {
  readonly basisId: string;
  readonly kind: CliKind;
  readonly executor?: CliExecutor;
  readonly text: string;
}
export interface CliReceiptRecord {
  readonly operationId: string;
  readonly id: string;
  readonly kind: CliKind;
  readonly executor?: CliExecutor;
  readonly projectId: string;
  readonly chapterId: string | null;
  readonly basisId: string;
  readonly createdAt: Date;
}
export interface CliContributionQuery extends PageQuery {
  readonly chapterId?: string;
  readonly operationId?: string;
}
export interface CliStoredContribution extends CliReceiptRecord {
  readonly grantId: string;
  readonly text: string;
}
export interface CliContributionDetailRecord extends CliReceiptRecord {
  readonly text: string;
  readonly question: string;
  readonly materials: readonly CliMaterial[];
  readonly stale: boolean;
}
export interface CliCatalogInput {
  readonly pairCode: string;
  readonly pairSessionId?: string;
  readonly shared?: true;
  readonly projectIds: readonly string[];
}
export interface CliCatalogInsert extends CliCatalogInput {
  readonly id: string;
  readonly sessionDigest: string;
}
export interface CliCatalogRecord {
  readonly id: string;
  readonly projectIds: readonly string[];
  readonly state: CliGrantState;
  readonly binding?: CliBinding | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}
export interface CliBook {
  readonly id: string;
  readonly title: string;
  readonly updatedAt: Date;
}
export interface CliSearch extends PageQuery {
  readonly q?: string;
}
export interface CliCatalogRepository {
  insert(input: CliCatalogInsert): Promise<void>;
  lockByCode(code: string): Promise<string | null>;
  get(id: string): Promise<CliCatalogRecord | null>;
  list(query: PageQuery): Promise<Page<CliCatalogRecord>>;
  revoke(id: string): Promise<void>;
  find(ids: readonly string[], id: string): Promise<CliBook | null>;
  search(grantId: string, ids: readonly string[], query: CliSearch): Promise<Page<CliBook>>;
}
export interface CliChatInput {
  readonly basisId: string;
  readonly expectedRevision: number;
  readonly clientMessageId: string;
  readonly content: string;
}
export interface CliReplyInput {
  readonly basisId: string;
  readonly expectedRevision: number;
  readonly turnId: string;
  readonly content: string;
  readonly executor: CliExecutor | null;
}
interface TurnBase {
  readonly id: string;
  readonly projectId: string;
  readonly basisId: string;
  readonly operationId: string;
  readonly expectedRevision: number;
  readonly createdAt: Date;
}
export interface CliQuestionRecord extends TurnBase {
  readonly operation: "cli.director.chat";
  readonly clientMessageId: string;
  readonly content: string;
}
export interface CliAnswerRecord extends TurnBase {
  readonly operation: "cli.director.reply";
  readonly clientMessageId: string;
  readonly assistantMessageId: string;
  readonly executor: CliReplyInput["executor"];
}
export type CliTurnReceiptRecord = CliQuestionRecord | CliAnswerRecord;
export interface CliListedGrantRecord extends CliGrantRecord {
  readonly pendingTurn?: CliQuestionRecord;
}
export interface CliGrantPage<T extends CliGrantRecord = CliGrantRecord> extends Page<T> {
  readonly activeGrantId: string | null;
}
export interface SourcedMessage {
  readonly message: ConversationMessageRecord;
  readonly executor: CliReplyInput["executor"] | null;
  // 外部历史的整对边界。只供帧截页选择游标，不属于消息正文。
  readonly beforeCursor?: string;
}
export interface CliHistoryPage extends Page<SourcedMessage> {
  readonly revision: number;
  readonly pending: CliQuestionRecord | null;
}
export interface CliHistoryRepository {
  checkSelection(projectId: string, ids: readonly string[]): Promise<void>;
  messages(
    projectId: string,
    conversationId: string,
    query: PageQuery,
    grant: CliGrantRecord | null
  ): Promise<Page<SourcedMessage>>;
}
export interface CliDirectorRepository {
  latest(grantIds: readonly string[]): Promise<ReadonlyMap<string, CliQuestionRecord>>;
  pending(grant: CliGrantRecord, revision: number): Promise<CliQuestionRecord | null>;
  question(grant: CliGrantRecord, turnId: string): Promise<CliQuestionRecord | null>;
  receipt(grant: CliGrantRecord, operationId: string): Promise<CliTurnReceiptRecord | null>;
  ask(
    grant: CliGrantRecord,
    conversationId: string,
    operationId: string,
    input: CliChatInput
  ): Promise<CliQuestionRecord>;
  answer(
    grant: CliGrantRecord,
    operationId: string,
    input: CliReplyInput,
    assistantId: string
  ): Promise<CliAnswerRecord>;
}
export interface CliRepository {
  readonly renewal: CliRenewalRepository;
  endPair(source: CliSessionProof, grant: CliEndPrincipal): Promise<boolean>;
  readonly director: CliDirectorRepository;
  readonly history: CliHistoryRepository;
  findByCode(pairCode: string): Promise<Pick<CliGrantRecord, "id" | "projectId"> | null>;
  readonly catalog: CliCatalogRepository;
  lockSource(projectId: string | null, grantId: string): Promise<boolean>;
  insert(grant: CliGrantInsert): Promise<void>;
  extend(projectId: string, id: string, expected: string, expires: string): Promise<boolean>;
  recordActivity(sessionDigest: string, grantId: string, projectId: string | null): Promise<boolean>;
  lockByCode(
    pairCode: string,
    mode: "share" | "update"
  ): Promise<Pick<CliGrantRecord, "id" | "projectId"> | null>;
  findById(projectId: string, id: string): Promise<CliGrantRecord | null>;
  list(projectId: string, input: PageQuery): Promise<CliGrantPage>;
  revoke(projectId: string, id: string): Promise<void>;
  receipt(grant: CliGrantRecord, operationId: string): Promise<CliReceiptRecord | null>;
  contributions(projectId: string, input: CliContributionQuery): Promise<Page<CliReceiptRecord>>;
  contribution(projectId: string, id: string): Promise<CliStoredContribution | null>;
  contribute(
    grant: CliGrantRecord,
    operationId: string,
    input: CliContributionInput
  ): Promise<CliReceiptRecord>;
}
