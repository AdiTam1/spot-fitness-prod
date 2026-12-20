-- "Every food a trainee ever logged" for the food search (2026-12).
-- The diary is one big JSON per trainee (trainees.logs, with chats and meal-history snapshots inside). These
-- functions flatten it INSIDE Postgres and return only one grouped row per food, so the Vercel function never loads
-- the row (FOT, memory, time). The TypeScript twin and the rules on top live in src/lib/loggedFoodIndex.ts; keep both
-- in step (same paths, same plausibility bounds, same coarse key).
--
-- What is read: logs.<YYYY-MM-DD>.meals.<slot>.items[] and their components[] (two levels). NOT meal-history
-- snapshots, aiSuggestedExtras, pendingCoachDeletedItems or chat quotes, and no non-date key (__profile_meta...).
--
-- Cost does not depend on how often anyone searches (agents may search on every food they log): the flattened list is
-- kept per trainee in trainee_logged_foods_cache and rebuilt only when the trainee row changed (xmin) AND the copy is
-- older than p_min_age_seconds (default 10 minutes). So at most one walk of the diary per trainee per 10 minutes,
-- whatever the number of calls; a call in between reads the cached copy (no walk). The price: a food logged in the
-- last few minutes can be missing from the list until the next rebuild (the app adds the user's own saves locally).
-- search_trainee_logged_foods filters the cached copy in the database, so an agent search moves only a few matching
-- rows to Vercel, never the whole list.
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

drop function if exists public.get_trainee_logs_stamp(text);
drop function if exists public.get_trainee_logged_foods(text, integer);

-- normalizeMatchText (src/lib/hebrewMatch.ts) in SQL: lower case, no niqqud, final letters as regular ones,
-- punctuation as spaces. No SET clause, so it is inlined.
create or replace function public.spot_norm_match(p text)
returns text
language sql
immutable
as $$
  select btrim(regexp_replace(regexp_replace(regexp_replace(
    translate(lower(coalesce(p, '')), 'ךםןףץ', 'כמנפצ'),
    '[\u0591-\u05C7]', '', 'g'),
    '[''"`׳״\-–—,.()/\\_:;!?+|]+', ' ', 'g'),
    '\s+', ' ', 'g'));
$$;

-- Cost: names are cleaned (regexp) only after a first grouping by the raw name, so a two-year diary with tens of
-- thousands of items runs the regular expressions a few hundred times, not once per item.
-- The walk itself (internal: called only by spot_logged_foods_cached).
create or replace function public.spot_build_trainee_logged_foods(p_id text, p_max integer default 3000)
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

create table if not exists public.trainee_logged_foods_cache (
  trainee_id text primary key references public.trainees(id) on delete cascade,
  source_stamp text not null,
  built_at timestamptz not null default now(),
  rows jsonb not null default '[]'::jsonb
);
alter table public.trainee_logged_foods_cache enable row level security;

-- The cached list, rebuilt when stale (see the header). No row = unknown trainee.
create or replace function public.spot_logged_foods_cached(p_id text, p_min_age_seconds integer default 600)
returns table (out_stamp text, out_rows jsonb)
language plpgsql
volatile
security invoker
set search_path = public
set statement_timeout = '6s'
as $$
declare
  cur text;
  c_stamp text;
  c_rows jsonb;
  c_built timestamptz;
  built jsonb;
begin
  select t.xmin::text into cur from public.trainees t where t.id = p_id;
  if cur is null then
    return;
  end if;
  select c.source_stamp, c.rows, c.built_at into c_stamp, c_rows, c_built
  from public.trainee_logged_foods_cache c where c.trainee_id = p_id;
  if c_stamp is null
     or (c_stamp <> cur and c_built < now() - make_interval(secs => greatest(0, coalesce(p_min_age_seconds, 600)))) then
    built := public.spot_build_trainee_logged_foods(p_id, 3000);
    if built is null then
      return;
    end if;
    c_stamp := coalesce(built->>'stamp', cur);
    c_rows := coalesce(built->'rows', '[]'::jsonb);
    insert into public.trainee_logged_foods_cache as c (trainee_id, source_stamp, built_at, rows)
    values (p_id, c_stamp, now(), c_rows)
    on conflict (trainee_id) do update
      set source_stamp = excluded.source_stamp, built_at = excluded.built_at, rows = excluded.rows;
  end if;
  out_stamp := c_stamp;
  out_rows := c_rows;
  return next;
end;
$$;

-- The app: the whole list, or { unchanged } when the caller already holds this stamp. NULL = unknown trainee.
create or replace function public.get_trainee_logged_foods(p_id text, p_since text default null, p_min_age_seconds integer default 600)
returns jsonb
language sql
volatile
security invoker
set search_path = public
as $$
  select case
    when p_since is not null and p_since = c.out_stamp then jsonb_build_object('stamp', c.out_stamp, 'unchanged', true)
    else jsonb_build_object('stamp', c.out_stamp, 'rows', c.out_rows)
  end
  from public.spot_logged_foods_cached(p_id, p_min_age_seconds) c;
$$;

-- Agents (MCP search_food): only rows whose normalized name contains every term (the caller sends the Hebrew stems of
-- the query words, a superset of what its own ranking accepts), exact and prefix matches first. NULL = unknown trainee.
create or replace function public.search_trainee_logged_foods(
  p_id text, p_query text, p_terms text[], p_limit integer default 60, p_min_age_seconds integer default 600
)
returns jsonb
language sql
volatile
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'stamp', c.out_stamp,
    'rows', coalesce((
      select jsonb_agg(m.r order by m.exact desc, m.prefix desc, m.uses desc, m.last_date desc)
      from (
        select x.r,
               x.n = q.qn as exact,
               left(x.n, length(q.qn)) = q.qn as prefix,
               coalesce(public.spot_jsonb_num(x.r->'uses'), 0) as uses,
               coalesce(x.r->>'lastDate', '') as last_date
        from (select r, public.spot_norm_match(r->>'name') as n from jsonb_array_elements(c.out_rows) r) x
        cross join (select public.spot_norm_match(p_query) as qn) q
        where coalesce((select bool_and(strpos(x.n, t) > 0) from unnest(p_terms) t where t <> ''), true)
        order by x.n = q.qn desc, left(x.n, length(q.qn)) = q.qn desc,
                 coalesce(public.spot_jsonb_num(x.r->'uses'), 0) desc, coalesce(x.r->>'lastDate', '') desc
        limit greatest(1, least(coalesce(p_limit, 60), 200))
      ) m
    ), '[]'::jsonb)
  )
  from public.spot_logged_foods_cached(p_id, p_min_age_seconds) c;
$$;

-- Agents (MCP list_logged_foods): one page of the cached list, names only, so the agent (a language model) can match by
-- meaning what a name search missed (another word, another language, a dish that contains it). NULL = unknown trainee.
create or replace function public.list_trainee_logged_foods(
  p_id text, p_sort text default 'most_used', p_offset integer default 0, p_limit integer default 200, p_min_age_seconds integer default 600
)
returns jsonb
language sql
volatile
security invoker
set search_path = public
as $$
  select jsonb_build_object(
    'stamp', c.out_stamp,
    'total', jsonb_array_length(c.out_rows),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object('name', p.r->>'name', 'uses', p.r->'uses', 'lastDate', p.r->>'lastDate', 'parentName', p.r->'parentName') order by p.ord)
      from (
        select x.r, row_number() over (
                 order by
                   case when p_sort = 'recent' then coalesce(x.r->>'lastDate', '') end desc,
                   coalesce(public.spot_jsonb_num(x.r->'uses'), 0) desc,
                   coalesce(x.r->>'lastDate', '') desc,
                   x.n
               ) as ord
        from jsonb_array_elements(c.out_rows) with ordinality as x(r, n)
      ) p
      where p.ord > greatest(0, coalesce(p_offset, 0))
        and p.ord <= greatest(0, coalesce(p_offset, 0)) + greatest(1, least(coalesce(p_limit, 200), 300))
    ), '[]'::jsonb)
  )
  from public.spot_logged_foods_cached(p_id, p_min_age_seconds) c;
$$;

do $$
declare
  r text;
  f text;
begin
  foreach f in array array[
    'public.spot_build_trainee_logged_foods(text, integer)',
    'public.spot_logged_foods_cached(text, integer)',
    'public.get_trainee_logged_foods(text, text, integer)',
    'public.search_trainee_logged_foods(text, text, text[], integer, integer)',
    'public.list_trainee_logged_foods(text, text, integer, integer, integer)'
  ] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke all on function %s from %I', f, r);
      end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', f);
    end if;
  end loop;
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on table public.trainee_logged_foods_cache from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on table public.trainee_logged_foods_cache to service_role;
  end if;
end $$;
