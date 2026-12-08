-- Windowed read of ONE trainee: the whole row, but `logs` holds only the days between p_from and p_to (YYYY-MM-DD,
-- inclusive) plus every non-date key (`__profile_meta` and friends). Used by the agent (MCP) read tools so that a
-- question about "today" or "the last 14 days" does not pull a year of meals, chats and history snapshots out of the
-- database just to throw most of it away. READ ONLY: never write a row obtained from here back (it is incomplete).
-- Idempotent. Without it the app falls back to the full single-row read, nothing breaks.
create or replace function public.get_trainee_logs_window(p_id text, p_from text, p_to text)
returns setof public.trainees
language sql
stable
security invoker
set search_path = public
as $$
  select (jsonb_populate_record(
            null::public.trainees,
            to_jsonb(t) || jsonb_build_object('logs', coalesce(f.logs, '{}'::jsonb))
         )).*
  from public.trainees t
  cross join lateral (
    select jsonb_object_agg(e.key, e.value) as logs
    from jsonb_each(case when jsonb_typeof(t.logs) = 'object' then t.logs else '{}'::jsonb end) as e
    where e.key !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       or (e.key >= p_from and e.key <= p_to)
  ) f
  where t.id = p_id;
$$;

revoke all on function public.get_trainee_logs_window(text, text, text) from public;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function public.get_trainee_logs_window(text, text, text) from %I', r);
    end if;
  end loop;
end $$;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.get_trainee_logs_window(text, text, text) to service_role;
  end if;
end $$;
