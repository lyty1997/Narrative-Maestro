-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：仅在没有调用证据时允许回退网关尝试表。
LOCK TABLE public.llm_gateway_attempts IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.llm_gateway_attempts) THEN
    RAISE EXCEPTION 'cannot discard gateway attempts' USING ERRCODE='23514';
  END IF;
END $$;
DROP TABLE public.llm_gateway_attempts;
DROP FUNCTION public.validate_gateway_attempt();
