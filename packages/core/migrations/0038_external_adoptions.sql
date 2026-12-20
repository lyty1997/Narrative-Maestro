-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：每条采纳只能指向一项合格的站内写作结果或本章收到的外部候选。

ALTER TABLE public.draft_adoptions
  ALTER COLUMN writing_id DROP NOT NULL,
  ADD COLUMN cli_contribution_id uuid UNIQUE REFERENCES public.cli_contributions(id),
  ADD CONSTRAINT adoption_one_candidate CHECK (num_nonnulls(writing_id,cli_contribution_id)=1);

-- 外部交付的章从不可变的授权范围获取。撤回授权不撤走作者已经收到的候选。
ALTER POLICY adoption_candidate ON public.draft_adoptions
  WITH CHECK (EXISTS (
    SELECT FROM public.director_writings w WHERE w.id=draft_adoptions.writing_id AND w.status='ready'
  ) OR EXISTS (
    SELECT FROM public.cli_contributions c JOIN public.cli_grants g
      ON g.id=c.grant_id AND g.basis_id=c.basis_id
    WHERE c.id=draft_adoptions.cli_contribution_id AND c.kind='draft'
      AND c.tenant_id=draft_adoptions.tenant_id AND c.user_id=draft_adoptions.user_id
      AND c.project_id=draft_adoptions.project_id AND g.chapter_id=draft_adoptions.chapter_id
  ));


-- 作者可能在预检或取文件之后失去资格。只允许锁定当前事务本人的成员行，
-- 避免授予业务连接修改成员表的权限，持锁至采纳落账或回滚。
CREATE FUNCTION public.lock_draft_adoption_owner() RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT EXISTS (
    SELECT FROM public.tenant_members m
    WHERE m.tenant_id=current_setting('app.tenant_id',true)::uuid
      AND m.user_id=current_setting('app.user_id',true)::uuid AND m.role='owner'
    FOR SHARE OF m
  )
$fn$;
REVOKE ALL ON FUNCTION public.lock_draft_adoption_owner() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lock_draft_adoption_owner() TO app_user;
