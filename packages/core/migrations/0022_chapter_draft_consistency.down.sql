-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：撤下 L2 三列一致性约束，保留现有草稿和版本，不重建无正文的历史残留。

ALTER TABLE IF EXISTS chapters DROP CONSTRAINT IF EXISTS chapters_draft_consistency;
