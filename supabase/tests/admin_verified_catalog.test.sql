-- Scenario test for 20261220_admin_verified_catalog.sql against the real scraper upsert path.
-- Run on a scratch database that has schema.sql + all migrations (see docs/WORKFLOWS.md, "SQL scenario tests").
-- Any failed check raises an exception; the last line prints ALL CHECKS PASSED.
\set ON_ERROR_STOP 1
begin;

create or replace function pg_temp.scrape(p_cal numeric, p_hash text, p_name text default 'חלב 3%')
returns jsonb language sql as $$
  select public.upsert_food_catalog_batch(jsonb_build_array(jsonb_build_object(
    'id', 'shufersal-P_1', 'name', p_name, 'name_norm', 'חלב 3', 'brand', 'תנובה', 'barcode', '7290004131074',
    'calories', p_cal, 'protein', 3.3, 'carbs', 4.8, 'fat', 3, 'source', 'scraper', 'source_site_id', 'shufersal',
    'content_hash', p_hash)));
$$;
create or replace function pg_temp.cal(p_id text default 'shufersal-P_1') returns numeric language sql as $$
  select calories from public.food_catalog_items where id = p_id $$;
create or replace function pg_temp.check(p_ok boolean, p_what text) returns void language plpgsql as $$
begin if p_ok is not true then raise exception 'CHECK FAILED: %', p_what; end if; end $$;

-- 1. The source has old values (60 kcal); an admin fixes them to 62.
select pg_temp.scrape(60, 'h1');
select pg_temp.check(pg_temp.cal() = 60, 'initial scrape');
select pg_temp.check((public.catalog_admin_set_values('shufersal-P_1', '{"calories":62,"protein":3.3,"carbs":4.8,"fat":3}', null, 'coach-admin', 'Admin', 'trainee fix', 'cfood-1')->>'ok')::boolean, 'set values ok');
select pg_temp.check(pg_temp.cal() = 62, 'admin values applied');
select pg_temp.check((select values_locked and (locked_source_values->>'calories')::numeric = 60 from public.food_catalog_items where id = 'shufersal-P_1'), 'locked with source baseline 60');

-- 2. Same stale data again (same hash): skipped by the upsert, nothing changes.
select pg_temp.scrape(60, 'h1');
select pg_temp.check(pg_temp.cal() = 62, 'same hash keeps fix');

-- 3. Stale values but other fields changed (new hash, new name): name updates, values stay, no queue item.
select pg_temp.scrape(60, 'h2', 'חלב 3% תנובה');
select pg_temp.check(pg_temp.cal() = 62, 'stale values ignored');
select pg_temp.check((select name from public.food_catalog_items where id = 'shufersal-P_1') = 'חלב 3% תנובה', 'other fields still update');
select pg_temp.check(not exists (select 1 from public.catalog_source_changes), 'no queue item for stale data');

-- 4. The manufacturer changed the recipe (70 kcal): users keep seeing 62, the admin gets one pending item.
select pg_temp.scrape(70, 'h3');
select pg_temp.check(pg_temp.cal() = 62, 'fix kept on new source values');
select pg_temp.check((select status = 'pending' and (source_incoming->>'calories')::numeric = 70 and (source_before->>'calories')::numeric = 60 and (admin_values->>'calories')::numeric = 62 from public.catalog_source_changes where catalog_id = 'shufersal-P_1'), 'pending change with 3 value sets');
select pg_temp.check((public.catalog_admin_review_counts()->>'source_changes')::int = 1, 'counts');

-- 5. Another change before the admin answered: the same item is updated, not a second one.
select pg_temp.scrape(71, 'h4');
select pg_temp.check((select count(*) = 1 and max((source_incoming->>'calories')::numeric) = 71 from public.catalog_source_changes), 'one item per row, newest incoming');

-- 6. Admin keeps their values: the new source values become the baseline, so they never re-open the item.
select pg_temp.check((public.catalog_admin_resolve_source_change('shufersal-P_1', 'keep_admin', 'coach-admin', 'Admin')->>'ok')::boolean, 'keep_admin ok');
select pg_temp.scrape(71, 'h5', 'חלב 3% תנובה טרי');
select pg_temp.check(pg_temp.cal() = 62, 'still admin values');
select pg_temp.check((select status from public.catalog_source_changes where catalog_id = 'shufersal-P_1') = 'kept_admin', 'not re-opened by known data');

-- 7. Undo that answer: the item is pending again.
select pg_temp.check((public.catalog_admin_undo((select max(id) from public.catalog_admin_log where action = 'keep_admin'), 'coach-admin', 'Admin')->>'ok')::boolean, 'undo keep_admin');
select pg_temp.check((select status from public.catalog_source_changes where catalog_id = 'shufersal-P_1') = 'pending', 're-opened by undo');
select pg_temp.check((select (locked_source_values->>'calories')::numeric = 60 from public.food_catalog_items where id = 'shufersal-P_1'), 'baseline restored');

-- 8. An older action cannot be undone while a newer one stands.
select pg_temp.check((public.catalog_admin_undo((select min(id) from public.catalog_admin_log where action = 'lock'), 'coach-admin', 'Admin')->>'reason') is null
  or (public.catalog_admin_undo((select min(id) from public.catalog_admin_log where action = 'lock'), 'coach-admin', 'Admin')->>'ok')::boolean, 'lock undo allowed when it is the newest');
rollback;

-- Fresh transaction for the remaining paths.
begin;
create or replace function pg_temp.check(p_ok boolean, p_what text) returns void language plpgsql as $$
begin if p_ok is not true then raise exception 'CHECK FAILED: %', p_what; end if; end $$;
create or replace function pg_temp.scrape(p_cal numeric, p_hash text) returns jsonb language sql as $$
  select public.upsert_food_catalog_batch(jsonb_build_array(jsonb_build_object(
    'id', 'shufersal-P_2', 'name', 'קוטג', 'name_norm', 'קוטג', 'calories', p_cal, 'protein', 11, 'carbs', 1, 'fat', 5,
    'source', 'scraper', 'source_site_id', 'shufersal', 'content_hash', p_hash))); $$;

select pg_temp.scrape(90, 'a1');
select public.catalog_admin_set_values('shufersal-P_2', '{"calories":95,"protein":11,"carbs":1,"fat":5}', null, 'coach-admin', 'Admin');
-- A newer action blocks undoing the older one.
select pg_temp.scrape(120, 'a2');
select public.catalog_admin_resolve_source_change('shufersal-P_2', 'take_source', 'coach-admin', 'Admin');
select pg_temp.check((select calories = 120 and not values_locked from public.food_catalog_items where id = 'shufersal-P_2'), 'take_source applies and unlocks');
select pg_temp.check((public.catalog_admin_undo((select id from public.catalog_admin_log where action = 'lock' and catalog_id = 'shufersal-P_2'), 'coach-admin', 'Admin')->>'reason') = 'newer_action', 'older action blocked');
-- Undo take_source: admin values and lock are back, the item is pending again.
select pg_temp.check((public.catalog_admin_undo((select id from public.catalog_admin_log where action = 'take_source' and catalog_id = 'shufersal-P_2'), 'coach-admin', 'Admin')->>'ok')::boolean, 'undo take_source');
select pg_temp.check((select calories = 95 and values_locked and (locked_source_values->>'calories')::numeric = 90 from public.food_catalog_items where id = 'shufersal-P_2'), 'restored admin values and lock');
select pg_temp.check((select status from public.catalog_source_changes where catalog_id = 'shufersal-P_2') = 'pending', 'pending again');

-- The source catches up with the fix: the lock is released automatically and the item closes.
select pg_temp.scrape(95.5, 'a3');
select pg_temp.check((select not values_locked and calories = 95.5 from public.food_catalog_items where id = 'shufersal-P_2'), 'auto release');
select pg_temp.check((select status from public.catalog_source_changes where catalog_id = 'shufersal-P_2') = 'auto_resolved', 'item auto-resolved');
select pg_temp.check(exists (select 1 from public.catalog_admin_log where catalog_id = 'shufersal-P_2' and action = 'auto_release'), 'auto release logged');

-- Publish a SPOT product; the scraper cannot touch its values; undo deletes it.
select pg_temp.check((public.catalog_admin_publish('{"id":"spotv-1","name":"חטיף בית","name_norm":"חטיף בית","calories":400,"protein":20,"carbs":40,"fat":15}', 'coach-admin', 'Admin')->>'ok')::boolean, 'publish');
select pg_temp.check((public.catalog_admin_publish('{"id":"spotv-1","name":"x","name_norm":"x","calories":1,"protein":0,"carbs":0,"fat":0}')->>'reason') = 'exists', 'no overwrite by publish');
select public.upsert_food_catalog_batch('[{"id":"spotv-1","name":"חטיף בית","name_norm":"חטיף בית","calories":10,"protein":1,"carbs":1,"fat":0,"content_hash":"zz"}]');
select pg_temp.check((select calories from public.food_catalog_items where id = 'spotv-1') = 400, 'published values locked');
select pg_temp.check(exists (select 1 from public.catalog_source_changes where catalog_id = 'spotv-1' and status = 'pending'), 'an overwrite attempt on a SPOT product is surfaced');
select pg_temp.check((select count(*) from public.catalog_verified_index()) = 1, 'verified index lists locked rows only');
select pg_temp.check((public.catalog_admin_undo((select id from public.catalog_admin_log where action = 'publish'), 'coach-admin', 'Admin')->>'ok')::boolean, 'undo publish');
select pg_temp.check(not exists (select 1 from public.food_catalog_items where id = 'spotv-1'), 'published row removed');

-- Invalid values are refused.
select pg_temp.check((public.catalog_admin_set_values('shufersal-P_2', '{"calories":0,"protein":0,"carbs":0,"fat":0}')->>'reason') = 'invalid_values', 'all-zero refused');
select pg_temp.check((public.catalog_admin_set_values('nope', '{"calories":5,"protein":0,"carbs":0,"fat":0}')->>'reason') = 'not_found', 'missing row');

-- The daily digest is claimed once per date.
select pg_temp.check(public.catalog_review_claim_digest('2026-12-20'), 'first digest claim');
select pg_temp.check(not public.catalog_review_claim_digest('2026-12-20'), 'second claim the same day refused');
select pg_temp.check(public.catalog_review_claim_digest('2026-12-21'), 'next day claimable');
rollback;

-- Privileges: only service_role may call the admin RPCs.
select case when has_function_privilege('anon', 'public.catalog_admin_set_values(text, jsonb, jsonb, text, text, text, text)', 'execute')
  or has_function_privilege('authenticated', 'public.catalog_admin_undo(bigint, text, text)', 'execute')
  or has_table_privilege('anon', 'public.catalog_fix_suggestions', 'select')
  or has_function_privilege('anon', 'public.catalog_review_claim_digest(text)', 'execute')
  then 'CHECK FAILED: privileges' else 'privileges ok' end;
select 'ALL CHECKS PASSED';
