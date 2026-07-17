-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：记录 0004 数据修复不可逆并保留规范化快照。

-- 数据修复不可逆：旧快照的原始 volume_id 不可信且无法重建，单独回滚 0004 时保留已修正值。
-- 完整回滚继续由 0003.down 把所有 chapter.create 成功 object 快照恢复为旧契约的 null。
