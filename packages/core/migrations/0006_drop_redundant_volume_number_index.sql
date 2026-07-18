-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：删除与 active 卷号唯一索引完全重复的普通索引。

-- 唯一索引 volumes_tenant_project_number_active_idx 已覆盖相同列、顺序与 partial 谓词，
-- 同时承载 active 默认卷读取；保留普通索引只会放大每次 Volume 写入和存储成本。
DROP INDEX IF EXISTS public.volumes_tenant_project_number_idx;
