-- Saved-meal texts for the semantic saved-meal search in /api/food/search (2026-12).
-- Returns ONLY id, title and up to 12 item names per preset of one trainee: no photos (presets may hold inline images),
-- no diary, no other profile data. The app's own copy lives in logs.__profile_meta.savedMeals (preferred, written by
-- the app) with the saved_meals column as the fallback, the same order the loader uses.
-- Idempotent. Without it the search still works: saved meals then match by name/stem only.
create or replace function public.get_trainee_saved_meal_texts(p_id text)
returns table (id text, title text, item_names text)
language sql
stable
security invoker
set search_path = public
as $$
  select
    left(coalesce(p->>'id', ''), 60) as id,
    left(coalesce(p->>'title', ''), 90) as title,
    (
      select string_agg(left(coalesce(i->>'name', ''), 60), ', ')
      from (
        select i
        from jsonb_array_elements(case when jsonb_typeof(p->'items') = 'array' then p->'items' else '[]'::jsonb end) as i
        limit 12
      ) items
    ) as item_names
  from public.trainees t
  cross join lateral jsonb_array_elements(
    case
      when jsonb_typeof(t.logs->'__profile_meta'->'savedMeals') = 'array' then t.logs->'__profile_meta'->'savedMeals'
      when jsonb_typeof(t.saved_meals) = 'array' then t.saved_meals
      else '[]'::jsonb
    end
  ) as p
  where t.id = p_id
    and jsonb_typeof(p) = 'object'
    and coalesce(p->>'id', '') <> ''
  limit 200;
$$;

revoke all on function public.get_trainee_saved_meal_texts(text) from public;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function public.get_trainee_saved_meal_texts(text) from %I', r);
    end if;
  end loop;
end $$;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.get_trainee_saved_meal_texts(text) to service_role;
  end if;
end $$;
