/**
 * 作者：lyty1997（Vincent-lu）
 * GitHub：https://github.com/lyty1997
 * 文件摘要：校验章节 URL 并注册当前项目的章节详情入口。
 */

import { UuidSchema } from "@narrative-maestro/shared";
import { notFound } from "next/navigation.js";
import * as React from "react";

import { ChapterWorkspace } from "../../../../../src/features/chapters/chapter-workspace.tsx";

export default async function ChapterDetailPage({
  params
}: Readonly<{ params: Promise<{ chapterId: string }> }>): Promise<React.ReactElement> {
  const { chapterId } = await params;
  const parsed = UuidSchema.safeParse(chapterId);
  if (!parsed.success) notFound();
  return <ChapterWorkspace chapterId={parsed.data.toLowerCase()} />;
}
