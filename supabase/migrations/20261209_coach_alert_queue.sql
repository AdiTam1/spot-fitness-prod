-- Coach alert batching: trainee activity alerts wait here (3 min for the app, 5 min for AI agents) and go out merged.
-- Only used when COACH_ALERT_BATCHING=true; without this migration the app keeps sending alerts immediately.
create table if not exists public.coach_alert_queue (
  trainee_id text primary key,
  due_at timestamptz not null,
  events jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists coach_alert_queue_due_idx on public.coach_alert_queue (due_at);
alter table public.coach_alert_queue enable row level security;
revoke all on table public.coach_alert_queue from public;

-- Appends events to the trainee's pending row; the row is due at the EARLIEST due time seen (a fixed window from the
-- first event, so constant activity cannot postpone the alert forever). Keeps the newest 40 events.
create or replace function public.enqueue_coach_alert(p_trainee_id text, p_events jsonb, p_due_at timestamptz)
returns void language sql security invoker set search_path = public as $$
  insert into public.coach_alert_queue (trainee_id, due_at, events)
  values (p_trainee_id, p_due_at, coalesce(p_events, '[]'::jsonb))
  on conflict (trainee_id) do update set
    due_at = least(public.coach_alert_queue.due_at, excluded.due_at),
    events = (
      select coalesce(jsonb_agg(s.e order by s.n), '[]'::jsonb)
      from (
        select x.e, x.n
        from jsonb_array_elements(public.coach_alert_queue.events || excluded.events) with ordinality as x(e, n)
        order by x.n desc
        limit 40
      ) s
    );
$$;

-- Takes (deletes and returns) the rows that are due. A row is claimed by exactly one caller (skip locked).
create or replace function public.claim_due_coach_alerts(p_now timestamptz, p_limit integer)
returns table (trainee_id text, events jsonb) language sql security invoker set search_path = public as $$
  delete from public.coach_alert_queue q
  where q.trainee_id in (
    select c.trainee_id from public.coach_alert_queue c
    where c.due_at <= p_now
    order by c.due_at
    limit greatest(1, least(coalesce(p_limit, 50), 200))
    for update skip locked
  )
  returning q.trainee_id, q.events;
$$;

revoke all on function public.enqueue_coach_alert(text, jsonb, timestamptz) from public;
revoke all on function public.claim_due_coach_alerts(timestamptz, integer) from public;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on table public.coach_alert_queue from %I', r);
      execute format('revoke all on function public.enqueue_coach_alert(text, jsonb, timestamptz) from %I', r);
      execute format('revoke all on function public.claim_due_coach_alerts(timestamptz, integer) from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant all on table public.coach_alert_queue to service_role;
    grant execute on function public.enqueue_coach_alert(text, jsonb, timestamptz) to service_role;
    grant execute on function public.claim_due_coach_alerts(timestamptz, integer) to service_role;
  end if;
end $$;
