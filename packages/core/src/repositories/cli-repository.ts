/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：分离无租户的配对身份核验与限定作者、作品的授权记录。
 */

import type { CliGrantState, CliKind, CliMaterial } from "@narrative-maestro/shared";
import type { TenantContext, PageQuery, Page } from "../context.ts";

export interface CliTarget {
  readonly revision: number;
  readonly gitRef: string | null;
  readonly draftRevision: number;
  readonly hasDraft: boolean;
}
export interface CliGrantInput {
  readonly projectId: string;
  readonly chapterId: string | null;
  readonly pairCode: string;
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
  readonly state: CliGrantState;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly title: string;
}

export interface CliContributionInput {
  readonly basisId: string;
  readonly kind: CliKind;
  readonly text: string;
}
export interface CliReceiptRecord {
  readonly operationId: string;
  readonly id: string;
  readonly kind: CliKind;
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
export interface CliIdentityReader {
  resolve(pairCode: string): Promise<TenantContext | null>;
}
export interface CliCatalogInput {
  readonly pairCode: string;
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
export interface CliRepository {
  readonly catalog: CliCatalogRepository;
  insert(grant: CliGrantInsert): Promise<void>;
  lockByCode(
    pairCode: string,
    mode: "share" | "update"
  ): Promise<Pick<CliGrantRecord, "id" | "projectId"> | null>;
  findById(projectId: string, id: string): Promise<CliGrantRecord | null>;
  list(projectId: string, input: PageQuery): Promise<Page<CliGrantRecord>>;
  revoke(projectId: string, id: string): Promise<void>;
  receipt(grant: CliGrantRecord, operationId: string): Promise<CliReceiptRecord | null>;
  contributions(projectId: string, input: CliContributionQuery): Promise<Page<CliReceiptRecord>>;
  contribution(projectId: string, id: string): Promise<CliStoredContribution | null>;
  contribute(
    grant: CliGrantRecord,
    operationId: string,
    kind: CliKind,
    text: string
  ): Promise<CliReceiptRecord>;
}
