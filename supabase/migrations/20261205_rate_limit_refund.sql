-- Refund of one persistent rate-limit hit (hour + day) after a SYSTEM failure (the AI provider failed and the
-- user got no answer). Capped per actor and day so a user cannot farm free calls by provoking failures.
-- Also (defensively, idempotent) revokes execute on consume_api_rate_limits from anon/authenticated; it was
-- verified that anon already could not run it, so this is a no-op there.

create or replace function public.refund_api_rate_limit(
  p_actor_key text,
  p_daily_refund_cap integer
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_hour_start timestamptz := date_trunc('hour', v_now);
  v_day_start timestamptz := (date_trunc('day', v_now at time zone 'Asia/Jerusalem') at time zone 'Asia/Jerusalem');
  v_key text := left(btrim(coalesce(p_actor_key, '')), 160);
  v_refund_key text := left('refund:' || v_key, 160);
  v_refunds integer := 0;
begin
  if v_key = '' or coalesce(p_daily_refund_cap, 0) <= 0 then
    return false;
  end if;

  insert into public.api_rate_limit_counters (bucket_key, window_start, window_seconds, hit_count, expires_at)
  values (v_refund_key, v_day_start, 86400, 0, v_day_start + interval '1 day' + interval '2 hours')
  on conflict (bucket_key, window_start, window_seconds) do nothing;

  select hit_count into v_refunds
  from public.api_rate_limit_counters
  where bucket_key = v_refund_key and window_start = v_day_start and window_seconds = 86400
  for update;

  if v_refunds >= p_daily_refund_cap then
    return false;
  end if;

  update public.api_rate_limit_counters
  set hit_count = hit_count + 1
  where bucket_key = v_refund_key and window_start = v_day_start and window_seconds = 86400;

  update public.api_rate_limit_counters
  set hit_count = greatest(0, hit_count - 1)
  where bucket_key = v_key and window_start = v_hour_start and window_seconds = 3600;

  update public.api_rate_limit_counters
  set hit_count = greatest(0, hit_count - 1)
  where bucket_key = v_key and window_start = v_day_start and window_seconds = 86400;

  return true;
end;
$$;

revoke all on function public.refund_api_rate_limit(text, integer) from public, anon, authenticated;
revoke all on function public.consume_api_rate_limits(text, integer, integer) from public, anon, authenticated;

notify pgrst, 'reload schema';
