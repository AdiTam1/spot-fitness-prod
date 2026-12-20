-- Slim read of ONE trainee for AI meal analysis / correction (/api/ai/analyze-meal): only what the AI prompt and the
-- access check use. Profile fields (name, status, goal, weights, onboarding, coach AI notes, learned preferences,
-- coach assignment) and the diary days between p_from and p_to (YYYY-MM-DD, inclusive). NOT returned: password,
-- email, templates, weight / measurement history, favourites, and the heavy parts of logs.__profile_meta (saved
-- meals with photos, custom foods, push history, coach alerts, check-ins, pending jobs, tokens...).
-- READ ONLY: never write a row obtained from here back (it is incomplete). Idempotent. Without it the route falls
-- back to get_trainee_logs_window, then to the full single-row read; nothing breaks.
create or replace function public.get_trainee_ai_context(p_id text, p_from text, p_to text)
returns jsonb
language sql
stable
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'id', t.id,
    'name', t.name,
    'status', t.status,
    'goal', t.goal,
    'current_weight', t.current_weight,
    'target_weight', t.target_weight,
    'onboarding', t.onboarding,
    'coach_ai_notes', t.coach_ai_notes,
    'ai_learned_preferences', t.ai_learned_preferences,
    'primary_coach_id', t.primary_coach_id,
    'shared_coach_ids', t.shared_coach_ids,
    'group_id', t.group_id,
    'logs', coalesce(d.days, '{}'::jsonb) || jsonb_build_object(
      '__profile_meta',
      jsonb_strip_nulls(jsonb_build_object(
        'onboarding', m.meta -> 'onboarding',
        'coachAiNotes', m.meta -> 'coachAiNotes',
        'aiLearnedPreferences', m.meta -> 'aiLearnedPreferences',
        'primaryCoachId', m.meta -> 'primaryCoachId',
        'sharedCoachIds', m.meta -> 'sharedCoachIds',
        'groupId', m.meta -> 'groupId',
        'sessionVersion', m.meta -> 'sessionVersion'
      ))
    )
  )
  from public.trainees t
  cross join lateral (
    select case when jsonb_typeof(t.logs -> '__profile_meta') = 'object' then t.logs -> '__profile_meta' else '{}'::jsonb end as meta
  ) m
  cross join lateral (
    select jsonb_object_agg(e.key, e.value) as days
    from jsonb_each(case when jsonb_typeof(t.logs) = 'object' then t.logs else '{}'::jsonb end) as e
    where e.key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' and e.key >= p_from and e.key <= p_to
  ) d
  where t.id = p_id;
$$;

revoke all on function public.get_trainee_ai_context(text, text, text) from public;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function public.get_trainee_ai_context(text, text, text) from %I', r);
    end if;
  end loop;
end $$;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.get_trainee_ai_context(text, text, text) to service_role;
  end if;
end $$;
