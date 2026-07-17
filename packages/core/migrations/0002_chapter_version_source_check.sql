-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：为章节版本来源字段增加数据库枚举约束。

-- 0002：chapter_versions.source 加 CHECK 约束（#28）。
--
-- 动机（读写防御不对称收口）：
--   · 写侧 TS 已安全——ChapterVersionInsert.source: ChapterVersionSource（writer|author|revert），
--     唯一插入点 chapter-service 写死 'author'/'revert'，应用写路径无法产生越界值；
--   · 但 DB 层 source 原为裸 text NOT NULL、**无约束**（0001），手工 SQL / 未来迁移可写入越界值；
--   · 读侧 mapper（apps/api chapter-mapper.versionResourceFields）用 wire z.enum(['writer','author','revert'])
--     兜底，越界值 → 裸 ZodError → 全局 onError 吞成 system.unknown/500（listVersions 单条坏行令整页 500，
--     fail-closed 成不透明错误）。读侧是唯一防线且降级不透明。
--
-- 治本：DB CHECK 使越界值**写入即被拒**，读侧 z.enum 退化为纯冗余防御（纵深）。
-- 取值集合须与另外两处严格同步（漏一处则读接口 500）：
--   ① 本 CHECK  ② core ChapterVersionSource 类型  ③ shared wire z.enum。
-- 见 chapter-mapper.ts versionResourceFields 注释与 known-issues「chapter_versions.source 三处枚举同步」。
ALTER TABLE chapter_versions
  ADD CONSTRAINT chapter_versions_source_check
  CHECK (source IN ('writer', 'author', 'revert'));
