-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：恢复仅模拟计价的约束。有真实本机尝试时由约束校验阻止降级，保留原记录。

ALTER TABLE public.writing_attempts
  DROP CONSTRAINT writing_attempts_pricing_check,
  ADD CONSTRAINT writing_attempts_pricing_check CHECK (
    pricing='{"mode":"mock","currency":"CNY","input":0,"output":0,"multiplier":1}'::jsonb
  );
DROP TRIGGER local_writing_price ON public.writing_attempts;
DROP FUNCTION public.set_local_writing_price();
