-- 0002 回滚：撤 chapter_versions.source 的 CHECK 约束（#28）。
-- IF EXISTS 使空跑安全（约束不存在时静默跳过），配合 db-rollback.sh 逆序回滚（0002.down → 0001.down）；
-- 0001.down 随后 DROP TABLE chapter_versions 会连约束一并清掉，本 DROP CONSTRAINT 在其之前先行、幂等无害。
ALTER TABLE chapter_versions
  DROP CONSTRAINT IF EXISTS chapter_versions_source_check;
