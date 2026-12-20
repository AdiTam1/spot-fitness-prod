-- Logged-food list: download only what changed (2026-12-19). Runs after 20261218_trainee_logged_foods.sql.
--
-- Before: the app's revalidation stamp was the trainee row's xmin, which moves on EVERY write to the row (steps sync,
-- water, chat, AI job status, any meal save). So after the 15-minute client TTL almost every drawer open downloaded the
-- whole list again (tens of KB, ~100 KB for a one-year diary) through Vercel (Fast Origin Transfer).
--
-- Now:
-- 1. The stamp is a hash of the list's CONTENT (order-independent). A write that does not change the list (steps,
--    water, chat...) leaves the stamp as it is, so the app gets { unchanged } (a few bytes).
-- 2. The cache keeps the previous content (prev_stamp / prev_rows). A caller holding exactly that previous version and
--    asking for a delta (p_delta) gets only the rows that changed ('upsert') and the names that left ('removed'),
--    usually a handful of rows after a meal save. Any other stamp gets the whole list.
-- The rebuild rule is unchanged: at most one walk of the diary per trainee per p_min_age_seconds after a row change.
-- Rebuilds happen only on read, so a client between two of its own fetches is normally exactly one version behind.
-- Idempotent.

alter table public.trainee_logged_foods_cache add column if not exists content_stamp text;
alter table public.trainee_logged_foods_cache add column if not exists prev_stamp text;
alter table public.trainee_logged_foods_cache add column if not exists prev_rows jsonb;

-- Content hash of a list of rows, independent of row order (ties in the build's order are not deterministic).
create or replace function public.spot_logged_rows_hash(p_rows jsonb)
returns text
language sql
immutable
as $$
  select md5(coalesce((select string_agg(e.value::text, ',' order by e.value::text) from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) e), ''));
$$;

-- Same signature as before (search/list call it): out_stamp is now the content hash.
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
  c_src text;
  c_rows jsonb;
  c_built timestamptz;
  c_content text;
  built jsonb;
  n_src text;
  n_rows jsonb;
  n_content text;
begin
  select t.xmin::text into cur from public.trainees t where t.id = p_id;
  if cur is null then
    return;
  end if;
  select c.source_stamp, c.rows, c.built_at, c.content_stamp into c_src, c_rows, c_built, c_content
  from public.trainee_logged_foods_cache c where c.trainee_id = p_id;
  if c_src is null
     or (c_src <> cur and c_built < now() - make_interval(secs => greatest(0, coalesce(p_min_age_seconds, 600)))) then
    built := public.spot_build_trainee_logged_foods(p_id, 3000);
    if built is null then
      return;
    end if;
    n_src := coalesce(built->>'stamp', cur);
    n_rows := coalesce(built->'rows', '[]'::jsonb);
    n_content := public.spot_logged_rows_hash(n_rows);
    if c_src is null then
      insert into public.trainee_logged_foods_cache as c (trainee_id, source_stamp, built_at, rows, content_stamp, prev_stamp, prev_rows)
      values (p_id, n_src, now(), n_rows, n_content, null, null)
      on conflict (trainee_id) do update
        set source_stamp = excluded.source_stamp, built_at = excluded.built_at, rows = excluded.rows,
            content_stamp = excluded.content_stamp;
    else
      c_content := coalesce(c_content, public.spot_logged_rows_hash(c_rows));
      if n_content = c_content then
        -- the row changed but the list did not (steps, water, chat...): keep the stamp and the previous version
        update public.trainee_logged_foods_cache
          set source_stamp = n_src, built_at = now(), content_stamp = n_content
          where trainee_id = p_id;
      else
        update public.trainee_logged_foods_cache
          set source_stamp = n_src, built_at = now(), rows = n_rows, content_stamp = n_content,
              prev_stamp = c_content, prev_rows = c_rows
          where trainee_id = p_id;
      end if;
    end if;
    c_rows := n_rows;
    c_content := n_content;
  elsif c_content is null then
    -- a copy built before this migration
    c_content := public.spot_logged_rows_hash(c_rows);
    update public.trainee_logged_foods_cache set content_stamp = c_content where trainee_id = p_id;
  end if;
  out_stamp := c_content;
  out_rows := c_rows;
  return next;
end;
$$;

drop function if exists public.get_trainee_logged_foods(text, text, integer);

-- The app: { unchanged } when the caller holds the current stamp; with p_delta and the previous stamp, only what
-- changed ({ base, upsert, removed }); otherwise the whole list. NULL = unknown trainee.
-- plpgsql on purpose: the second statement must see the cache row the first one may have just rebuilt.
create or replace function public.get_trainee_logged_foods(
  p_id text, p_since text default null, p_min_age_seconds integer default 600, p_delta boolean default false
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = public
as $$
declare
  c_stamp text;
  c_rows jsonb;
  k_prev_stamp text;
  k_prev_rows jsonb;
begin
  select c.out_stamp, c.out_rows into c_stamp, c_rows from public.spot_logged_foods_cached(p_id, p_min_age_seconds) c;
  if c_stamp is null then
    return null;
  end if;
  if p_since is not null and p_since = c_stamp then
    return jsonb_build_object('stamp', c_stamp, 'unchanged', true);
  end if;
  if coalesce(p_delta, false) and p_since is not null then
    select k.prev_stamp, k.prev_rows into k_prev_stamp, k_prev_rows
    from public.trainee_logged_foods_cache k where k.trainee_id = p_id;
    if k_prev_stamp is not null and k_prev_rows is not null and p_since = k_prev_stamp then
      -- Groups are by the app's food key (catalog id, else the normalized name: loggedFoodKey in
      -- src/lib/loggedFoodIndex.ts), because the app merges rows of one key into one entry. For every key that changed,
      -- 'upsert' carries ALL its current rows and 'removed' all its previous ones, so the app can drop the key and rebuild
      -- the entry from the rows (exact counts even when several rows share a key).
      return (
        with cur as (
          select e.value as r,
                 case when coalesce(e.value->>'catalogId', '') <> '' then 'c:' || (e.value->>'catalogId')
                      else 'n:' || public.spot_norm_match(e.value->>'name') end as fk
          from jsonb_array_elements(c_rows) e
        ),
        prev as (
          select e.value as r,
                 case when coalesce(e.value->>'catalogId', '') <> '' then 'c:' || (e.value->>'catalogId')
                      else 'n:' || public.spot_norm_match(e.value->>'name') end as fk
          from jsonb_array_elements(k_prev_rows) e
        ),
        changed as (
          select fk from (select r, fk from cur except select r, fk from prev) a
          union
          select fk from (select r, fk from prev except select r, fk from cur) b
        )
        select jsonb_build_object(
          'stamp', c_stamp,
          'base', p_since,
          'upsert', coalesce((select jsonb_agg(cur.r) from cur where cur.fk in (select fk from changed)), '[]'::jsonb),
          'removed', coalesce((
            select jsonb_agg(jsonb_build_object('name', prev.r->'name', 'catalogId', prev.r->'catalogId'))
            from prev where prev.fk in (select fk from changed)
          ), '[]'::jsonb)
        )
      );
    end if;
  end if;
  return jsonb_build_object('stamp', c_stamp, 'rows', c_rows);
end;
$$;

do $$
declare
  r text;
  f text;
begin
  foreach f in array array[
    'public.spot_logged_rows_hash(jsonb)',
    'public.spot_logged_foods_cached(text, integer)',
    'public.get_trainee_logged_foods(text, text, integer, boolean)'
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
end $$;
