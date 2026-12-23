-- Coach/admin roster rows: the whole trainee row, but `logs` holds only the days from p_from (YYYY-MM-DD) on, the
-- older days that carry a conversation (the coach inbox lists those whatever their age), and every non-date key
-- (`__profile_meta` and friends). The roster needs no other old day; the trainee a coach opens is read whole.
-- READ ONLY: never write a row obtained from here back (it is incomplete).
-- Idempotent. Without it the app reads the full rows and drops the old days itself: nothing breaks, nothing is saved.
create or replace function public.get_trainees_roster_rows(p_ids text[], p_from text)
returns setof public.trainees
language sql
stable
security invoker
set search_path = public
as $$
  select (jsonb_populate_record(t, jsonb_build_object('logs', coalesce(f.logs, '{}'::jsonb)))).*
  from public.trainees t
  cross join lateral (
    select jsonb_object_agg(e.key, e.value) as logs
    from jsonb_each(case when jsonb_typeof(t.logs) = 'object' then t.logs else '{}'::jsonb end) as e
    where e.key !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
       or e.key >= p_from
       or jsonb_path_exists(e.value, '$.meals.*.chat[*]')
       or jsonb_path_exists(e.value, '$.meals.*.coachFeedback ? (@ like_regex "[^ ]")')
  ) f
  where t.id = any(p_ids);
$$;

revoke all on function public.get_trainees_roster_rows(text[], text) from public;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function public.get_trainees_roster_rows(text[], text) from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.get_trainees_roster_rows(text[], text) to service_role;
  end if;
end $$;
