-- 作者：lyty1997（Vincent-lu）
-- GitHub：https://github.com/lyty1997
-- 文件摘要：本机 Writer 记录独立的零外部支出快照，不给业务账号添加定价写权限。

ALTER TABLE public.writing_attempts
  DROP CONSTRAINT writing_attempts_pricing_check,
  ADD CONSTRAINT writing_attempts_pricing_check CHECK (
    pricing = CASE WHEN provider='local_openai'
      THEN '{"mode":"local","currency":"CNY","input":0,"output":0,"multiplier":1}'::jsonb
      ELSE '{"mode":"mock","currency":"CNY","input":0,"output":0,"multiplier":1}'::jsonb
    END
  );

CREATE FUNCTION public.set_local_writing_price() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $price$
BEGIN
  NEW.pricing := jsonb_set(NEW.pricing, '{mode}', '"local"'::jsonb);
  RETURN NEW;
END
$price$;

CREATE TRIGGER local_writing_price BEFORE INSERT ON public.writing_attempts
  FOR EACH ROW WHEN (NEW.provider='local_openai') EXECUTE FUNCTION public.set_local_writing_price();
REVOKE ALL ON FUNCTION public.set_local_writing_price() FROM PUBLIC;
