-- Admin-verified catalog values ("SPOT verified") + trainee fix suggestions + source-change review queue.
--
-- 1. A super admin can replace the per-100 g values of a catalog row (from a trainee's "fix values" copy) or
--    publish a new product for everyone. Such a row is LOCKED: scrapers/importers keep updating its name,
--    image, units, etc., but never its calories/protein/carbs/fat.
-- 2. When a source later sends values for a locked row, the guard trigger decides:
--      * same as the admin values (within rounding)  -> the source caught up: the lock is released.
--      * same as the source values the admin fixed   -> still the old (wrong) data: nothing to do.
--      * anything else (e.g. a new recipe)            -> kept as a pending item in catalog_source_changes.
-- 3. Every admin action is logged in catalog_admin_log (with the previous values) and can be undone.
-- 4. catalog_fix_suggestions: one row per trainee "fix values" product, the admin's review queue.
-- Service role only. Idempotent: safe to run more than once.

alter table public.food_catalog_items add column if not exists values_locked boolean not null default false;
-- The values the SOURCE showed when the admin fixed the row (null for a product SPOT published itself).
alter table public.food_catalog_items add column if not exists locked_source_values jsonb;
alter table public.food_catalog_items add column if not exists locked_at timestamptz;
alter table public.food_catalog_items add column if not exists locked_by text;

create index if not exists idx_food_catalog_values_locked
  on public.food_catalog_items (id)
  where values_locked;

-- Equal within rounding (the catalog stores numeric(6,1); sources round kcal to whole numbers): 1 kcal, 0.1 g.
-- Kept tight on purpose: a real fix can be as small as 2 kcal.
create or replace function public.catalog_macros_close(a jsonb, b jsonb)
returns boolean
language sql
immutable
set search_path = public
as $$
  select a is not null and b is not null
    and abs(coalesce((a->>'calories')::numeric, 0) - coalesce((b->>'calories')::numeric, 0)) <= 1
    and abs(coalesce((a->>'protein')::numeric, 0) - coalesce((b->>'protein')::numeric, 0)) <= 0.1
    and abs(coalesce((a->>'carbs')::numeric, 0) - coalesce((b->>'carbs')::numeric, 0)) <= 0.1
    and abs(coalesce((a->>'fat')::numeric, 0) - coalesce((b->>'fat')::numeric, 0)) <= 0.1;
$$;

create table if not exists public.catalog_source_changes (
  catalog_id text primary key references public.food_catalog_items(id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'kept_admin', 'took_source', 'auto_resolved')),
  admin_values jsonb not null,          -- what users see now (the admin's values)
  source_before jsonb,                  -- what the source showed when the admin fixed it
  source_incoming jsonb not null,       -- what the source shows now
  first_detected_at timestamptz not null default now(),
  detected_at timestamptz not null default now(),
  notified_at timestamptz,              -- immediate push sent (backlog rule); null = not yet
  resolved_at timestamptz,
  resolved_by text
);
create index if not exists catalog_source_changes_status_idx
  on public.catalog_source_changes (status, detected_at desc);

create table if not exists public.catalog_admin_log (
  id bigserial primary key,
  catalog_id text not null,
  action text not null check (action in (
    'lock', 'publish', 'keep_admin', 'take_source', 'auto_release', 'undo'
  )),
  before_state jsonb,                   -- {exists, values, units, values_locked, locked_source_values}
  after_values jsonb,
  suggestion_id text,
  actor_id text,
  actor_name text,
  note text,
  created_at timestamptz not null default now(),
  undone_at timestamptz,
  undone_by text
);
create index if not exists catalog_admin_log_catalog_idx on public.catalog_admin_log (catalog_id, created_at desc);
create index if not exists catalog_admin_log_created_idx on public.catalog_admin_log (created_at desc);

create table if not exists public.catalog_fix_suggestions (
  id text primary key,                  -- the trainee's custom food id
  trainee_id text not null,
  catalog_id text not null,             -- the row the trainee corrected (fixedFrom.catalogId)
  status text not null default 'pending'
    check (status in ('pending', 'applied', 'published', 'dismissed')),
  payload jsonb not null,               -- {name, brand, barcode, category, per100g, units, image, fixedFrom, traineeName}
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  notified_at timestamptz,
  resolved_at timestamptz,
  resolved_by text,
  resolution jsonb
);
create index if not exists catalog_fix_suggestions_status_idx
  on public.catalog_fix_suggestions (status, created_at desc);
create index if not exists catalog_fix_suggestions_catalog_idx
  on public.catalog_fix_suggestions (catalog_id);

alter table public.catalog_source_changes enable row level security;
alter table public.catalog_admin_log enable row level security;
alter table public.catalog_fix_suggestions enable row level security;
revoke all on public.catalog_source_changes from anon, authenticated;
revoke all on public.catalog_admin_log from anon, authenticated;
revoke all on public.catalog_fix_suggestions from anon, authenticated;
grant select, insert, update, delete on public.catalog_source_changes to service_role;
grant select, insert, update, delete on public.catalog_admin_log to service_role;
grant select, insert, update, delete on public.catalog_fix_suggestions to service_role;
grant usage, select on sequence public.catalog_admin_log_id_seq to service_role;

-- ---------------------------------------------------------------------------------------------------------
-- Guard: no writer except the admin RPCs below can change the macros of a locked row.
-- ---------------------------------------------------------------------------------------------------------
create or replace function public.food_catalog_guard_locked_values()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_incoming jsonb;
  v_admin jsonb;
begin
  if not old.values_locked then
    return new;
  end if;
  if coalesce(current_setting('spot.catalog_admin_write', true), '') = '1' then
    return new;
  end if;
  if new.calories = old.calories and new.protein = old.protein
     and new.carbs = old.carbs and new.fat = old.fat then
    return new;
  end if;

  v_incoming := jsonb_build_object('calories', new.calories, 'protein', new.protein, 'carbs', new.carbs, 'fat', new.fat);
  v_admin := jsonb_build_object('calories', old.calories, 'protein', old.protein, 'carbs', old.carbs, 'fat', old.fat);

  -- Checked FIRST: still the old source data the admin already corrected (the common daily case).
  if old.locked_source_values is not null
     and public.catalog_macros_close(v_incoming, old.locked_source_values) then
    new.calories := old.calories;
    new.protein := old.protein;
    new.carbs := old.carbs;
    new.fat := old.fat;
    return new;
  end if;

  if public.catalog_macros_close(v_incoming, v_admin) then
    -- The source now agrees with the fix: release the lock, nothing for the admin to do.
    new.values_locked := false;
    new.locked_source_values := null;
    new.locked_at := null;
    new.locked_by := null;
    update public.catalog_source_changes
      set status = 'auto_resolved', resolved_at = now(), resolved_by = 'source'
      where catalog_id = old.id and status = 'pending';
    insert into public.catalog_admin_log (catalog_id, action, before_state, after_values, note)
    values (
      old.id, 'auto_release',
      jsonb_build_object('exists', true, 'values', v_admin, 'units', old.units, 'values_locked', true,
                         'locked_source_values', old.locked_source_values),
      v_incoming,
      'המקור התעדכן לערכים המתוקנים — הנעילה שוחררה'
    );
    return new;
  end if;

  -- New source values (e.g. a new recipe): keep the admin values and queue the item for the admin.
  new.calories := old.calories;
  new.protein := old.protein;
  new.carbs := old.carbs;
  new.fat := old.fat;

  insert into public.catalog_source_changes as c (
    catalog_id, status, admin_values, source_before, source_incoming, first_detected_at, detected_at
  )
  values (old.id, 'pending', v_admin, old.locked_source_values, v_incoming, now(), now())
  on conflict (catalog_id) do update set
    admin_values = excluded.admin_values,
    source_before = excluded.source_before,
    source_incoming = excluded.source_incoming,
    first_detected_at = case when c.status = 'pending' then c.first_detected_at else now() end,
    detected_at = case
      when c.status = 'pending' and public.catalog_macros_close(c.source_incoming, excluded.source_incoming)
        then c.detected_at
      else now()
    end,
    notified_at = case
      when c.status = 'pending' and public.catalog_macros_close(c.source_incoming, excluded.source_incoming)
        then c.notified_at
      else null
    end,
    status = 'pending',
    resolved_at = null,
    resolved_by = null;
  return new;
end;
$$;

drop trigger if exists food_catalog_guard_locked_values on public.food_catalog_items;
create trigger food_catalog_guard_locked_values
  before update on public.food_catalog_items
  for each row
  execute function public.food_catalog_guard_locked_values();

-- ---------------------------------------------------------------------------------------------------------
-- Admin RPCs (service role only). Values are per 100 g: {calories, protein, carbs, fat}.
-- ---------------------------------------------------------------------------------------------------------
create or replace function public.catalog_values_valid(v jsonb)
returns boolean
language sql
immutable
set search_path = public
as $$
  select v is not null and jsonb_typeof(v) = 'object'
    and coalesce((v->>'calories')::numeric, -1) between 0 and 950
    and coalesce((v->>'protein')::numeric, -1) between 0 and 100
    and coalesce((v->>'carbs')::numeric, -1) between 0 and 100
    and coalesce((v->>'fat')::numeric, -1) between 0 and 100
    and ((v->>'calories')::numeric > 0 or (v->>'protein')::numeric > 0
         or (v->>'carbs')::numeric > 0 or (v->>'fat')::numeric > 0);
$$;

-- Replace the values of an existing row and lock it. p_units (optional array) replaces the units too.
create or replace function public.catalog_admin_set_values(
  p_id text,
  p_values jsonb,
  p_units jsonb default null,
  p_actor_id text default null,
  p_actor_name text default null,
  p_note text default null,
  p_suggestion_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.food_catalog_items%rowtype;
  v_before jsonb;
  v_log_id bigint;
begin
  if not public.catalog_values_valid(p_values) then
    return jsonb_build_object('ok', false, 'reason', 'invalid_values');
  end if;
  select * into r from public.food_catalog_items where id = p_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  v_before := jsonb_build_object(
    'exists', true,
    'values', jsonb_build_object('calories', r.calories, 'protein', r.protein, 'carbs', r.carbs, 'fat', r.fat),
    'units', r.units,
    'values_locked', r.values_locked,
    'locked_source_values', r.locked_source_values
  );
  perform set_config('spot.catalog_admin_write', '1', true);
  update public.food_catalog_items set
    calories = round((p_values->>'calories')::numeric, 1),
    protein = round((p_values->>'protein')::numeric, 1),
    carbs = round((p_values->>'carbs')::numeric, 1),
    fat = round((p_values->>'fat')::numeric, 1),
    units = case when jsonb_typeof(p_units) = 'array' and jsonb_array_length(p_units) > 0 then p_units else units end,
    values_locked = true,
    -- Keep the ORIGINAL source values across repeated fixes: that is what the source will keep sending.
    locked_source_values = case
      when r.values_locked then r.locked_source_values
      else v_before->'values'
    end,
    locked_at = now(),
    locked_by = p_actor_id,
    updated_at = now()
  where id = p_id;
  perform set_config('spot.catalog_admin_write', '', true);
  -- A pending source change for this row is answered by the new values.
  update public.catalog_source_changes
    set status = 'kept_admin', resolved_at = now(), resolved_by = p_actor_id
    where catalog_id = p_id and status = 'pending';
  insert into public.catalog_admin_log (catalog_id, action, before_state, after_values, suggestion_id, actor_id, actor_name, note)
  values (p_id, 'lock', v_before, p_values, p_suggestion_id, p_actor_id, p_actor_name, p_note)
  returning id into v_log_id;
  return jsonb_build_object('ok', true, 'log_id', v_log_id);
end;
$$;

-- Publish a new SPOT-verified product (no source to compare with). p_item = a catalog row as jsonb.
create or replace function public.catalog_admin_publish(
  p_item jsonb,
  p_actor_id text default null,
  p_actor_name text default null,
  p_note text default null,
  p_suggestion_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_id text := left(btrim(coalesce(p_item->>'id', '')), 120);
  v_values jsonb := jsonb_build_object(
    'calories', (p_item->>'calories')::numeric, 'protein', (p_item->>'protein')::numeric,
    'carbs', (p_item->>'carbs')::numeric, 'fat', (p_item->>'fat')::numeric);
  v_log_id bigint;
begin
  if v_id = '' or coalesce(btrim(p_item->>'name'), '') = '' or coalesce(btrim(p_item->>'name_norm'), '') = '' then
    return jsonb_build_object('ok', false, 'reason', 'invalid_item');
  end if;
  if not public.catalog_values_valid(v_values) then
    return jsonb_build_object('ok', false, 'reason', 'invalid_values');
  end if;
  if exists (select 1 from public.food_catalog_items where id = v_id) then
    return jsonb_build_object('ok', false, 'reason', 'exists');
  end if;
  insert into public.food_catalog_items (
    id, name, name_norm, brand, category, barcode, calories, protein, carbs, fat, units,
    source, source_site_id, source_site_name, source_url, values_locked, locked_source_values,
    locked_at, locked_by, updated_at
  ) values (
    v_id,
    left(btrim(p_item->>'name'), 180),
    left(btrim(p_item->>'name_norm'), 280),
    left(coalesce(btrim(p_item->>'brand'), ''), 100),
    left(coalesce(btrim(p_item->>'category'), ''), 100),
    nullif(left(regexp_replace(coalesce(p_item->>'barcode', ''), '[^0-9]', '', 'g'), 20), ''),
    round((v_values->>'calories')::numeric, 1),
    round((v_values->>'protein')::numeric, 1),
    round((v_values->>'carbs')::numeric, 1),
    round((v_values->>'fat')::numeric, 1),
    case when jsonb_typeof(p_item->'units') = 'array' and jsonb_array_length(p_item->'units') > 0
      then p_item->'units' else '[{"label":"100 גרם","grams":100}]'::jsonb end,
    'scraper',
    coalesce(nullif(btrim(p_item->>'source_site_id'), ''), 'spot_verified'),
    coalesce(nullif(btrim(p_item->>'source_site_name'), ''), 'מאומת ע״י SPOT'),
    nullif(btrim(coalesce(p_item->>'source_url', '')), ''),
    true, null, now(), p_actor_id, now()
  );
  insert into public.catalog_admin_log (catalog_id, action, before_state, after_values, suggestion_id, actor_id, actor_name, note)
  values (v_id, 'publish', jsonb_build_object('exists', false), v_values, p_suggestion_id, p_actor_id, p_actor_name, p_note)
  returning id into v_log_id;
  return jsonb_build_object('ok', true, 'log_id', v_log_id, 'id', v_id);
end;
$$;

-- Answer a pending source change: keep the admin values (the new source values become the known baseline,
-- so the same data never re-opens the item) or take the source values (and release the lock).
create or replace function public.catalog_admin_resolve_source_change(
  p_id text,
  p_choice text,
  p_actor_id text default null,
  p_actor_name text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  c public.catalog_source_changes%rowtype;
  r public.food_catalog_items%rowtype;
  v_before jsonb;
begin
  select * into c from public.catalog_source_changes where catalog_id = p_id for update;
  if not found or c.status <> 'pending' then
    return jsonb_build_object('ok', false, 'reason', 'not_pending');
  end if;
  select * into r from public.food_catalog_items where id = p_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  v_before := jsonb_build_object(
    'exists', true,
    'values', jsonb_build_object('calories', r.calories, 'protein', r.protein, 'carbs', r.carbs, 'fat', r.fat),
    'units', r.units, 'values_locked', r.values_locked, 'locked_source_values', r.locked_source_values);

  if p_choice = 'keep_admin' then
    update public.food_catalog_items set locked_source_values = c.source_incoming where id = p_id;
    update public.catalog_source_changes set status = 'kept_admin', resolved_at = now(), resolved_by = p_actor_id
      where catalog_id = p_id;
    insert into public.catalog_admin_log (catalog_id, action, before_state, after_values, actor_id, actor_name)
    values (p_id, 'keep_admin', v_before, c.admin_values, p_actor_id, p_actor_name);
  elsif p_choice = 'take_source' then
    if not public.catalog_values_valid(c.source_incoming) then
      return jsonb_build_object('ok', false, 'reason', 'invalid_values');
    end if;
    perform set_config('spot.catalog_admin_write', '1', true);
    update public.food_catalog_items set
      calories = (c.source_incoming->>'calories')::numeric,
      protein = (c.source_incoming->>'protein')::numeric,
      carbs = (c.source_incoming->>'carbs')::numeric,
      fat = (c.source_incoming->>'fat')::numeric,
      values_locked = false, locked_source_values = null, locked_at = null, locked_by = null,
      updated_at = now()
    where id = p_id;
    perform set_config('spot.catalog_admin_write', '', true);
    update public.catalog_source_changes set status = 'took_source', resolved_at = now(), resolved_by = p_actor_id
      where catalog_id = p_id;
    insert into public.catalog_admin_log (catalog_id, action, before_state, after_values, actor_id, actor_name)
    values (p_id, 'take_source', v_before, c.source_incoming, p_actor_id, p_actor_name);
  else
    return jsonb_build_object('ok', false, 'reason', 'invalid_choice');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

-- Undo one admin action (lock / publish / keep_admin / take_source): the row goes back to its state before it.
-- Only the newest not-undone action of a row can be undone (older ones would restore a stale state).
create or replace function public.catalog_admin_undo(
  p_log_id bigint,
  p_actor_id text default null,
  p_actor_name text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  l public.catalog_admin_log%rowtype;
  v_newer bigint;
  v_vals jsonb;
begin
  select * into l from public.catalog_admin_log where id = p_log_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if l.undone_at is not null then
    return jsonb_build_object('ok', false, 'reason', 'already_undone');
  end if;
  if l.action not in ('lock', 'publish', 'keep_admin', 'take_source') then
    return jsonb_build_object('ok', false, 'reason', 'not_undoable');
  end if;
  select id into v_newer from public.catalog_admin_log
    where catalog_id = l.catalog_id and id > l.id and undone_at is null and action <> 'undo'
    limit 1;
  if v_newer is not null then
    return jsonb_build_object('ok', false, 'reason', 'newer_action');
  end if;

  perform set_config('spot.catalog_admin_write', '1', true);
  if l.action = 'publish' then
    delete from public.food_catalog_items where id = l.catalog_id;
  else
    v_vals := l.before_state->'values';
    update public.food_catalog_items set
      calories = (v_vals->>'calories')::numeric,
      protein = (v_vals->>'protein')::numeric,
      carbs = (v_vals->>'carbs')::numeric,
      fat = (v_vals->>'fat')::numeric,
      units = coalesce(l.before_state->'units', units),
      values_locked = coalesce((l.before_state->>'values_locked')::boolean, false),
      locked_source_values = case
        when coalesce((l.before_state->>'values_locked')::boolean, false) then l.before_state->'locked_source_values'
        else null
      end,
      locked_at = case
        when coalesce((l.before_state->>'values_locked')::boolean, false) then coalesce(locked_at, now())
        else null
      end,
      updated_at = now()
    where id = l.catalog_id;
  end if;
  perform set_config('spot.catalog_admin_write', '', true);
  -- Undoing an answer to a source change re-opens it: identical scrapes are skipped by content hash, so the
  -- source would never raise it again on its own.
  if l.action in ('keep_admin', 'take_source') then
    update public.catalog_source_changes
      set status = 'pending', resolved_at = null, resolved_by = null, notified_at = now()
      where catalog_id = l.catalog_id;
  end if;

  update public.catalog_admin_log set undone_at = now(), undone_by = p_actor_id where id = l.id;
  insert into public.catalog_admin_log (catalog_id, action, before_state, after_values, actor_id, actor_name, note)
  values (l.catalog_id, 'undo', null, l.before_state->'values', p_actor_id, p_actor_name, 'ביטול פעולה #' || l.id);
  return jsonb_build_object('ok', true, 'catalog_id', l.catalog_id, 'action', l.action);
end;
$$;

-- Ids and values of every locked row: grounding trusts them, built-in products are patched with them.
create or replace function public.catalog_verified_index()
returns table (id text, calories numeric, protein numeric, carbs numeric, fat numeric, locked_at timestamptz)
language sql
stable
security definer
set search_path = public
as $$
  select i.id, i.calories, i.protein, i.carbs, i.fat, i.locked_at
  from public.food_catalog_items i
  where i.values_locked
  order by i.locked_at desc nulls last
  limit 20000;
$$;

-- Pending work for the admin, in one cheap call.
create or replace function public.catalog_admin_review_counts()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'suggestions', (select count(*) from public.catalog_fix_suggestions where status = 'pending'),
    'source_changes', (select count(*) from public.catalog_source_changes where status = 'pending')
  );
$$;

-- Small key/value state for the review notifications (the daily digest date).
create table if not exists public.catalog_review_state (
  key text primary key,
  value jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.catalog_review_state enable row level security;
revoke all on public.catalog_review_state from anon, authenticated;
grant select, insert, update, delete on public.catalog_review_state to service_role;

-- Claim today's digest: true for exactly one caller per date, so overlapping cron runs never send it twice.
create or replace function public.catalog_review_claim_digest(p_date text)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_claimed text;
begin
  insert into public.catalog_review_state (key, value, updated_at)
  values ('digest', jsonb_build_object('date', p_date), now())
  on conflict (key) do update
    set value = excluded.value, updated_at = now()
    where public.catalog_review_state.value->>'date' is distinct from p_date
  returning key into v_claimed;
  return v_claimed is not null;
end;
$$;

revoke all on function public.catalog_review_claim_digest(text) from public, anon, authenticated;
grant execute on function public.catalog_review_claim_digest(text) to service_role;

revoke all on function public.catalog_admin_set_values(text, jsonb, jsonb, text, text, text, text) from public, anon, authenticated;
revoke all on function public.catalog_admin_publish(jsonb, text, text, text, text) from public, anon, authenticated;
revoke all on function public.catalog_admin_resolve_source_change(text, text, text, text) from public, anon, authenticated;
revoke all on function public.catalog_admin_undo(bigint, text, text) from public, anon, authenticated;
revoke all on function public.catalog_verified_index() from public, anon, authenticated;
revoke all on function public.catalog_admin_review_counts() from public, anon, authenticated;
grant execute on function public.catalog_admin_set_values(text, jsonb, jsonb, text, text, text, text) to service_role;
grant execute on function public.catalog_admin_publish(jsonb, text, text, text, text) to service_role;
grant execute on function public.catalog_admin_resolve_source_change(text, text, text, text) to service_role;
grant execute on function public.catalog_admin_undo(bigint, text, text) to service_role;
grant execute on function public.catalog_verified_index() to service_role;
grant execute on function public.catalog_admin_review_counts() to service_role;

notify pgrst, 'reload schema';
