/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：约束单次目录快照的身份、版本、显示号和顺序，隔离内部文件定位。
 */

import type { ProjectId, ChapterId, VolumeId } from "../context.ts";

export interface ChapterCatalog {
  readonly revision: number;
  readonly storyOrderRevision: number;
  readonly numbering: "continuous" | "per_volume";
  readonly volumes: readonly { id: VolumeId; number: number; title: string }[];
  readonly chapters: readonly {
    readonly id: ChapterId;
    readonly volumeId: VolumeId;
    readonly title: string;
    readonly displayNumber: number;
    readonly effectiveOrder: number;
    readonly inMainOrder: boolean;
    readonly inStory: boolean;
  }[];
}

export interface CatalogRepository {
  read(projectId: ProjectId): Promise<ChapterCatalog | null>;
}
