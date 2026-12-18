-- "Every food a trainee ever logged" for the food search (2026-12).
-- The diary is one big JSON per trainee (trainees.logs, with chats and meal-history snapshots inside). These
-- functions flatten it INSIDE Postgres and return only one grouped row per food, so the Vercel function never loads
-- the row (FOT, memory, time). The TypeScript twin and the rules on top live in src/lib/loggedFoodIndex.ts; keep both
-- in step (same paths, same plausibility bounds, same coarse key).
--
-- What is read: logs.<YYYY-MM-DD>.meals.<slot>.items[] and their components[] (two levels). NOT meal-history
-- snapshots, aiSuggestedExtras, pendingCoachDeletedItems or chat quotes, and no non-date key (__profile_meta...).
--
-- Stamp: the row's xmin. Postgres gives every UPDATE of the row a new xmin, whichever code path wrote it, so a cached
-- list can be revalidated without trusting the app to bump updated_at. Read in the same snapshot as the rows.
-- Idempotent. Without these functions the app's search keeps working without the logged-foods section.

create or replace function public.spot_try_numeric(p text)
returns numeric
language sql
immutable
as $$
  select case when p ~ '^\s*-?[0-9]*\.?[0-9]+([eE][-+]?[0-9]+)?\s*$' then p::numeric else null end;
$$;

-- A JSON number, or a numeric string (older rows), as numeric; anything else null. Cheap for the common case.
-- These two helpers touch no table and have no SET clause ON PURPOSE: Postgres inlines a SQL function only without
-- one, and a non-inlined call per value cost ~0.7 s on a one-year diary.
create or replace function public.spot_jsonb_num(v jsonb)
returns numeric
language sql
immutable
as $$
  select case jsonb_typeof(v)
    when 'number' then (v::text)::numeric
    when 'string' then public.spot_try_numeric(v #>> '{}')
    else null
  end;
$$;

create or replace function public.get_trainee_logs_stamp(p_id text)
returns text
language sql
stable
security invoker
set search_path = public
as $$
  select t.xmin::text from public.trainees t where t.id = p_id;
$$;

-- Cost: names are cleaned (regexp) only after a first grouping by the raw name, so a two-year diary with tens of
-- thousands of items runs the regular expressions a few hundred times, not once per item.
create or replace function public.get_trainee_logged_foods(p_id text, p_max integer default 3000)
returns jsonb
language sql
stable
security invoker
set search_path = public
set statement_timeout = '6s'
as $$
  -- No CTE holds the whole `logs` value: a materialized copy of a multi-MB JSON cost more than the walk itself.
  with days as (
    select e.key as d, e.value as day
    from public.trainees t
    cross join lateral jsonb_each(case when jsonb_typeof(t.logs) = 'object' then t.logs else '{}'::jsonb end) as e
    where t.id = p_id
      and e.key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
      and jsonb_typeof(e.value) = 'object'
      and jsonb_typeof(e.value->'meals') = 'object'
  ),
  meals as (
    select d, m.value as meal, row_number() over (partition by d order by m.key) as mo
    from days cross join lateral jsonb_each(days.day->'meals') as m
    where jsonb_typeof(m.value) = 'object' and jsonb_typeof(m.value->'items') = 'array'
  ),
  l1 as (
    select d, i.value as it, null::text as parent, (mo * 1000000 + i.n * 10000) as ord
    from meals cross join lateral jsonb_array_elements(meals.meal->'items') with ordinality as i(value, n)
  ),
  l2 as (
    select d, c.value as it, l1.it->>'name' as parent, (ord + c.n * 100) as ord
    from l1 cross join lateral jsonb_array_elements(
      case when jsonb_typeof(l1.it->'components') = 'array' then l1.it->'components' else '[]'::jsonb end
    ) with ordinality as c(value, n)
  ),
  l3 as (
    select d, c.value as it, coalesce(nullif(btrim(coalesce(l2.it->>'name', '')), ''), l2.parent) as parent, (ord + c.n) as ord
    from l2 cross join lateral jsonb_array_elements(
      case when jsonb_typeof(l2.it->'components') = 'array' then l2.it->'components' else '[]'::jsonb end
    ) with ordinality as c(value, n)
  ),
  occ as (
    select d, parent, ord, it,
           coalesce(it->>'name', '') as raw_name,
           nullif(left(btrim(coalesce(it->>'matchedCatalogId', '')), 120), '') as catalog_id,
           public.spot_jsonb_num(it->'grams') as grams
    from (select * from l1 union all select * from l2 union all select * from l3) x
    where jsonb_typeof(it) = 'object'
  ),
  valued as materialized (
    select d, parent, ord, it, raw_name, catalog_id, grams,
           coalesce(public.spot_jsonb_num(it->'per100g'->'calories'), public.spot_jsonb_num(it->'macros'->'calories') / grams * 100) as kcal,
           coalesce(public.spot_jsonb_num(it->'per100g'->'protein'), public.spot_jsonb_num(it->'macros'->'protein') / grams * 100) as protein,
           coalesce(public.spot_jsonb_num(it->'per100g'->'carbs'), public.spot_jsonb_num(it->'macros'->'carbs') / grams * 100) as carbs,
           coalesce(public.spot_jsonb_num(it->'per100g'->'fat'), public.spot_jsonb_num(it->'macros'->'fat') / grams * 100) as fat
    from occ
    where grams > 0 and grams <= 5000
  ),
  valid as (
    select * from valued
    where kcal >= 0 and protein >= 0 and carbs >= 0 and fat >= 0
      and kcal <= 950 and protein + carbs + fat <= 105
  ),
  -- first grouping: by the raw spelling (no regexp yet)
  raw_ranked as (
    select *,
           row_number() over (partition by catalog_id, raw_name order by d desc, ord desc) as rn,
           count(*) over (partition by catalog_id, raw_name) as uses
    from valid
  ),
  cleaned as (
    select r.*,
           left(regexp_replace(btrim(raw_name), '\s+', ' ', 'g'), 80) as name,
           nullif(left(regexp_replace(btrim(coalesce(parent, '')), '\s+', ' ', 'g'), 80), '') as parent_name
    from raw_ranked r
    where rn = 1
  ),
  keyed as (
    select *, case when catalog_id is not null then 'c:' || catalog_id else 'n:' || lower(name) end as k
    from cleaned
    where name <> '' and name ~ '[^0-9[:space:].,]'
  ),
  -- second grouping: spellings that clean to the same key
  ranked as (
    select *,
           row_number() over (partition by k order by d desc, ord desc) as rn2,
           sum(uses) over (partition by k) as total_uses
    from keyed
  ),
  picked as (
    select * from ranked where rn2 = 1 order by d desc, total_uses desc limit greatest(1, least(coalesce(p_max, 3000), 5000))
  )
  select jsonb_build_object(
    'stamp', (select t.xmin::text from public.trainees t where t.id = p_id),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', name,
        'catalogId', catalog_id,
        'uses', total_uses,
        'lastDate', d,
        'grams', round(grams, 1),
        'calories', round(kcal, 1),
        'protein', round(protein, 1),
        'carbs', round(carbs, 1),
        'fat', round(fat, 1),
        'unitLabel', left(coalesce(it->>'unitLabel', ''), 40),
        'source', left(coalesce(it->>'source', ''), 20),
        'parentName', parent_name
      ) order by d desc, total_uses desc)
      from picked
    ), '[]'::jsonb)
  )
  where exists (select 1 from public.trainees t where t.id = p_id);
$$;

revoke all on function public.get_trainee_logs_stamp(text) from public;
revoke all on function public.get_trainee_logged_foods(text, integer) from public;
do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function public.get_trainee_logs_stamp(text) from %I', r);
      execute format('revoke all on function public.get_trainee_logged_foods(text, integer) from %I', r);
    end if;
  end loop;
end $$;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.get_trainee_logs_stamp(text) to service_role;
    grant execute on function public.get_trainee_logged_foods(text, integer) to service_role;
  end if;
end $$;
