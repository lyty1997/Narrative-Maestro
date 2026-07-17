-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：移除章节版本来源字段的数据库约束。

-- 0002 回滚：撤 chapter_versions.source 的 CHECK 约束（#28）。
-- 表级 `ALTER TABLE IF EXISTS` + 约束级 `DROP CONSTRAINT IF EXISTS` 双重 IF EXISTS 使空跑安全（#27/#28 复核修复）：
-- 关键——`DROP CONSTRAINT IF EXISTS` 只护约束不护表；db-rollback.sh 按降序逆序回滚（0002.down 在 0001.down 之前跑），
-- 而 stability.yml 是 rollback-first（空库上先 db:rollback），此时 chapter_versions 表尚不存在，缺表级 IF EXISTS 会抛
-- `relation "chapter_versions" does not exist` → ON_ERROR_STOP=1 令整个 rollback 步骤挂掉。加表级 IF EXISTS 后仅 NOTICE 跳过。
-- 0001.down 随后 DROP TABLE chapter_versions 会连约束一并清掉，本 DROP CONSTRAINT 在其之前先行、幂等无害。
ALTER TABLE IF EXISTS chapter_versions
  DROP CONSTRAINT IF EXISTS chapter_versions_source_check;
