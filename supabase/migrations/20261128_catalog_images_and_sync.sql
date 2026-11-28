-- =====================================================================
-- SPOT FITNESS — Catalog Images (R2 CDN), Incremental Scraper Checkpoints,
-- & Atomic 3-Layer Skip-Unchanged Upsert Migration (Idempotent)
-- Safe to run on spot-db-prod while existing Vercel deployment is live.
-- =====================================================================

-- 1. Extend public.food_catalog_items with R2 image pipeline, content hash,
--    completeness bitmask, and source lastmod metadata.
alter table public.food_catalog_items
  add column if not exists image_url text;
alter table public.food_catalog_items
  add column if not exists source_image_url text;
alter table public.food_catalog_items
  add column if not exists source_image_hash text;
alter table public.food_catalog_items
  add column if not exists image_status text not null default 'none';
alter table public.food_catalog_items
  add column if not exists image_attempts integer not null default 0;
alter table public.food_catalog_items
  add column if not exists image_updated_at timestamptz;
alter table public.food_catalog_items
  add column if not exists content_hash text;
alter table public.food_catalog_items
  add column if not exists data_completeness smallint not null default 0;
alter table public.food_catalog_items
  add column if not exists source_lastmod text;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'chk_food_catalog_image_status'
      and conrelid = 'public.food_catalog_items'::regclass
  ) then
    alter table public.food_catalog_items
      add constraint chk_food_catalog_image_status
      check (image_status in ('none', 'pending', 'synced', 'failed', 'disabled'));
  end if;
end $$;

-- Partial index for prioritized R2 WebP image backfill worker
create index if not exists idx_food_catalog_image_queue
  on public.food_catalog_items (pick_count desc, updated_at desc)
  where image_status = 'pending' and image_attempts < 3;

-- Partial index for Layer-1 Pre-Scrape Guard (HTML/sitemap freshness checks)
create index if not exists idx_food_catalog_source_url
  on public.food_catalog_items (source_site_id, source_url)
  where source_url is not null;

-- 2. Optimize existing FTS search-fields trigger so non-text updates skip Hebrew tokenization
create or replace function public.food_catalog_sync_search_fields()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'UPDATE'
     and new.name is not distinct from old.name
     and new.brand is not distinct from old.brand
     and new.category is not distinct from old.category
     and new.search_tsv is not null
     and coalesce(new.search_tokens, '') <> '' then
    return new;
  end if;

  new.search_tokens := left(
    public.normalize_hebrew_food(coalesce(new.name, '') || ' ' || coalesce(new.brand, '')),
    400
  );
  new.search_tsv :=
    setweight(to_tsvector('simple', coalesce(public.normalize_hebrew_food(new.name), '')), 'A') ||
    setweight(to_tsvector('simple', coalesce(public.normalize_hebrew_food(new.brand), '')), 'B') ||
    setweight(to_tsvector('simple', coalesce(public.normalize_hebrew_food(new.category), '')), 'C');
  return new;
end;
$$;

-- Completeness Bitmask Trigger (runs after column mutations via alphabetical name trg_z_...):
--   +1  : Valid core macros (calories/protein/carbs/fat)
--   +2  : Brand present
--   +4  : Barcode present
--   +8  : Real package/serving units (grams <> 100)
--   +16 : Synced R2 image URL present
create or replace function public.food_catalog_compute_completeness()
returns trigger
language plpgsql
as $$
declare
  v_mask smallint := 0;
  v_has_real_unit boolean := false;
begin
  if coalesce(new.calories, 0) > 0
     or coalesce(new.protein, 0) > 0
     or coalesce(new.carbs, 0) > 0
     or coalesce(new.fat, 0) > 0 then
    v_mask := v_mask + 1;
  end if;

  if coalesce(btrim(new.brand), '') <> '' then
    v_mask := v_mask + 2;
  end if;

  if coalesce(btrim(new.barcode), '') <> '' then
    v_mask := v_mask + 4;
  end if;

  if jsonb_typeof(new.units) = 'array' then
    select exists (
      select 1
      from jsonb_array_elements(new.units) as u
      where coalesce((u->>'grams')::numeric, 100) <> 100
    )
    into v_has_real_unit;
    if v_has_real_unit then
      v_mask := v_mask + 8;
    end if;
  end if;

  if new.image_status = 'synced' and coalesce(btrim(new.image_url), '') <> '' then
    v_mask := v_mask + 16;
  end if;

  new.data_completeness := v_mask;
  return new;
end;
$$;

drop trigger if exists trg_food_catalog_z_completeness on public.food_catalog_items;
create trigger trg_food_catalog_z_completeness
before insert or update on public.food_catalog_items
for each row execute function public.food_catalog_compute_completeness();

-- One-time safe backfill of data_completeness for existing rows
update public.food_catalog_items
set data_completeness = (
  (case when coalesce(calories, 0) > 0 or coalesce(protein, 0) > 0 or coalesce(carbs, 0) > 0 or coalesce(fat, 0) > 0 then 1 else 0 end)
  + (case when coalesce(btrim(brand), '') <> '' then 2 else 0 end)
  + (case when coalesce(btrim(barcode), '') <> '' then 4 else 0 end)
  + (case when jsonb_typeof(units) = 'array' and exists (
      select 1 from jsonb_array_elements(units) u where coalesce((u->>'grams')::numeric, 100) <> 100
    ) then 8 else 0 end)
  + (case when image_status = 'synced' and coalesce(btrim(image_url), '') <> '' then 16 else 0 end)
)::smallint
where data_completeness = 0;

-- 3. Extend public.user_food_history with catalog image_url & update batch RPC
alter table public.user_food_history
  add column if not exists image_url text;

create or replace function public.record_user_food_history_batch(
  p_user_id text,
  p_items jsonb
)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_saved integer := 0;
  v_catalog_ids text[];
begin
  if coalesce(btrim(p_user_id), '') = '' or p_items is null or jsonb_typeof(p_items) <> 'array' then
    return 0;
  end if;

  with raw_incoming as (
    select
      nullif(btrim(el->>'foodKey'), '') as food_key,
      nullif(btrim(el->>'catalogId'), '') as catalog_id,
      left(coalesce(nullif(btrim(el->>'name'), ''), 'מוצר'), 180) as name,
      left(coalesce(btrim(el->>'brand'), ''), 100) as brand,
      left(coalesce(btrim(el->>'category'), ''), 100) as category,
      nullif(regexp_replace(coalesce(el->>'barcode', ''), '[^0-9]', '', 'g'), '') as barcode,
      greatest(0, least(950, coalesce((el->>'calories')::numeric, 0))) as calories,
      greatest(0, least(100, coalesce((el->>'protein')::numeric, 0))) as protein,
      greatest(0, least(100, coalesce((el->>'carbs')::numeric, 0))) as carbs,
      greatest(0, least(100, coalesce((el->>'fat')::numeric, 0))) as fat,
      case when jsonb_typeof(el->'units') = 'array' then el->'units' else '[]'::jsonb end as units,
      nullif(btrim(el->>'lastUnitLabel'), '') as last_unit_label,
      case when (el->>'lastGrams') is not null then greatest(1, least(5000, (el->>'lastGrams')::numeric)) else null end as last_grams,
      coalesce(nullif(btrim(el->>'source'), ''), 'catalog') as source,
      nullif(btrim(el->>'sourceSiteId'), '') as source_site_id,
      nullif(btrim(el->>'sourceSiteName'), '') as source_site_name,
      nullif(btrim(el->>'sourceUrl'), '') as source_url,
      case
        when coalesce(btrim(coalesce(el->>'imageUrl', el->>'imageDataUrl')), '') ~* '^https?://'
          or coalesce(btrim(coalesce(el->>'imageUrl', el->>'imageDataUrl')), '') like '/api/media/view?path=%'
          then left(btrim(coalesce(el->>'imageUrl', el->>'imageDataUrl')), 500)
        else null
      end as image_url,
      case when el->>'actionKind' in ('picked', 'barcode', 'logged') then el->>'actionKind' else 'picked' end as action_kind
    from jsonb_array_elements(p_items) as el
    limit 20
  ),
  incoming as (
    select distinct on (food_key) *
    from raw_incoming
    where food_key is not null and (calories > 0 or protein > 0 or carbs > 0 or fat > 0)
  ),
  upserted as (
    insert into public.user_food_history (
      user_id, food_key, catalog_id, name, brand, category, barcode,
      calories, protein, carbs, fat, units, last_unit_label, last_grams,
      source, source_site_id, source_site_name, source_url, image_url,
      action_kind, use_count, last_used_at
    )
    select
      p_user_id, food_key, catalog_id, name, brand, category, barcode,
      calories, protein, carbs, fat, units, last_unit_label, last_grams,
      source, source_site_id, source_site_name, source_url, image_url,
      action_kind, 1, now()
    from incoming
    on conflict (user_id, food_key) do update set
      catalog_id = coalesce(excluded.catalog_id, user_food_history.catalog_id),
      name = excluded.name,
      brand = case when excluded.brand <> '' then excluded.brand else user_food_history.brand end,
      category = case when excluded.category <> '' then excluded.category else user_food_history.category end,
      barcode = coalesce(excluded.barcode, user_food_history.barcode),
      calories = excluded.calories,
      protein = excluded.protein,
      carbs = excluded.carbs,
      fat = excluded.fat,
      units = case when jsonb_typeof(excluded.units) = 'array' and jsonb_array_length(excluded.units) > 0 then excluded.units else user_food_history.units end,
      last_unit_label = coalesce(excluded.last_unit_label, user_food_history.last_unit_label),
      last_grams = coalesce(excluded.last_grams, user_food_history.last_grams),
      source = excluded.source,
      source_site_id = coalesce(excluded.source_site_id, user_food_history.source_site_id),
      source_site_name = coalesce(excluded.source_site_name, user_food_history.source_site_name),
      source_url = coalesce(excluded.source_url, user_food_history.source_url),
      image_url = coalesce(excluded.image_url, user_food_history.image_url),
      action_kind = case
        when user_food_history.action_kind = 'barcode' or excluded.action_kind = 'barcode' then 'barcode'
        else excluded.action_kind
      end,
      use_count = user_food_history.use_count + 1,
      last_used_at = now()
    returning catalog_id
  )
  select count(*), array_agg(catalog_id) filter (where catalog_id is not null)
  into v_saved, v_catalog_ids
  from upserted;

  if v_catalog_ids is not null and array_length(v_catalog_ids, 1) > 0 then
    perform public.increment_food_pick_counts(v_catalog_ids);
  end if;

  delete from public.user_food_history
  where user_id = p_user_id
    and food_key in (
      select food_key
      from public.user_food_history
      where user_id = p_user_id
      order by last_used_at desc
      offset 120
    );

  return v_saved;
end;
$$;

-- 4. Incremental Scraper Sync Checkpoints Table with Distributed Lease Lock (RLS restricted)
create table if not exists public.scraper_sync_checkpoints (
  source_id text primary key,
  cursor_state jsonb not null default '{}'::jsonb,
  status text not null default 'idle',
  last_run_at timestamptz,
  completed_full_cycle_at timestamptz,
  last_inserted_count integer not null default 0,
  last_updated_count integer not null default 0,
  last_skipped_count integer not null default 0,
  total_items_in_source integer not null default 0,
  cycle_count integer not null default 0,
  last_error text,
  runner_host text,
  locked_until timestamptz,
  lock_owner text,
  constraint chk_scraper_checkpoint_status
    check (status in ('idle', 'in_progress', 'completed', 'error'))
);

alter table public.scraper_sync_checkpoints enable row level security;
drop policy if exists "Service role only scraper_sync_checkpoints" on public.scraper_sync_checkpoints;

-- Atomic Lease Acquisition RPC (prevents overlapping Hetzner Worker + manual runs)
create or replace function public.acquire_scraper_checkpoint_lease(
  p_source_id text,
  p_lock_owner text,
  p_ttl_seconds integer default 300
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_src text := nullif(btrim(coalesce(p_source_id, '')), '');
  v_owner text := nullif(btrim(coalesce(p_lock_owner, '')), '');
  v_ttl integer := greatest(30, least(7200, coalesce(p_ttl_seconds, 300)));
  v_row public.scraper_sync_checkpoints%rowtype;
begin
  if v_src is null or v_owner is null then
    return jsonb_build_object('acquired', false, 'reason', 'invalid_args');
  end if;

  insert into public.scraper_sync_checkpoints (
    source_id, cursor_state, status, locked_until, lock_owner, last_run_at
  )
  values (
    v_src, '{}'::jsonb, 'in_progress', now() + make_interval(secs => v_ttl), v_owner, now()
  )
  on conflict (source_id) do update set
    locked_until = now() + make_interval(secs => v_ttl),
    lock_owner = v_owner,
    status = 'in_progress',
    last_run_at = now()
  where public.scraper_sync_checkpoints.locked_until is null
     or public.scraper_sync_checkpoints.locked_until < now()
     or public.scraper_sync_checkpoints.lock_owner = v_owner
  returning * into v_row;

  if not found then
    return jsonb_build_object('acquired', false, 'reason', 'already_locked');
  end if;

  return jsonb_build_object(
    'acquired', true,
    'sourceId', v_row.source_id,
    'cursorState', v_row.cursor_state,
    'cycleCount', v_row.cycle_count,
    'totalItemsInSource', v_row.total_items_in_source,
    'completedFullCycleAt', v_row.completed_full_cycle_at,
    'lockedUntil', v_row.locked_until
  );
end;
$$;

create or replace function public.release_scraper_checkpoint_lease(
  p_source_id text,
  p_lock_owner text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.scraper_sync_checkpoints
  set locked_until = null,
      lock_owner = null
  where source_id = p_source_id
    and lock_owner = p_lock_owner;
  return found;
end;
$$;

-- 5. Layer-2 Atomic Skip-Unchanged Catalog Batch Upsert RPC
--    - Pre-deduplicates by id inside SQL (prevents ERROR 21000)
--    - Skips untouched rows completely via WHERE ... IS DISTINCT FROM
--    - Non-destructive COALESCE preserves existing R2 image_url, brand, barcode, units, pick_count, embedding
create or replace function public.upsert_food_catalog_batch(p_items jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_total integer := 0;
  v_inserted integer := 0;
  v_updated integer := 0;
  v_queued_images integer := 0;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    return jsonb_build_object(
      'total', 0,
      'inserted', 0,
      'updated', 0,
      'skipped_unchanged', 0,
      'queued_images', 0
    );
  end if;

  v_total := jsonb_array_length(p_items);
  if v_total = 0 then
    return jsonb_build_object(
      'total', 0,
      'inserted', 0,
      'updated', 0,
      'skipped_unchanged', 0,
      'queued_images', 0
    );
  end if;

  with parsed as (
    select
      left(btrim(coalesce(el->>'id', '')), 120) as id,
      left(regexp_replace(btrim(coalesce(el->>'name', '')), '\s+', ' ', 'g'), 180) as name,
      left(btrim(coalesce(el->>'name_norm', el->>'nameNorm', '')), 280) as name_norm,
      left(regexp_replace(btrim(coalesce(el->>'brand', '')), '\s+', ' ', 'g'), 100) as brand,
      left(btrim(coalesce(el->>'category', '')), 100) as category,
      nullif(left(regexp_replace(coalesce(el->>'barcode', ''), '[^0-9]', '', 'g'), 20), '') as barcode,
      greatest(0, least(950, coalesce((el->>'calories')::numeric, 0)))::numeric(6,1) as calories,
      greatest(0, least(100, coalesce((el->>'protein')::numeric, 0)))::numeric(6,1) as protein,
      greatest(0, least(100, coalesce((el->>'carbs')::numeric, 0)))::numeric(6,1) as carbs,
      greatest(0, least(100, coalesce((el->>'fat')::numeric, 0)))::numeric(6,1) as fat,
      case
        when jsonb_typeof(el->'units') = 'array' and jsonb_array_length(el->'units') > 0
          then el->'units'
        else '[{"label":"100 גרם","grams":100}]'::jsonb
      end as units,
      (
        jsonb_typeof(el->'units') = 'array'
        and exists (
          select 1
          from jsonb_array_elements(el->'units') u
          where coalesce((u->>'grams')::numeric, 100) <> 100
        )
      ) as has_real_units,
      coalesce(nullif(btrim(el->>'source'), ''), 'scraper') as source,
      nullif(btrim(coalesce(el->>'source_site_id', el->>'sourceSiteId', '')), '') as source_site_id,
      nullif(btrim(coalesce(el->>'source_site_name', el->>'sourceSiteName', '')), '') as source_site_name,
      nullif(btrim(coalesce(el->>'source_url', el->>'sourceUrl', '')), '') as source_url,
      nullif(btrim(coalesce(el->>'source_lastmod', el->>'sourceLastmod', '')), '') as source_lastmod,
      nullif(btrim(coalesce(el->>'content_hash', el->>'contentHash', '')), '') as content_hash,
      nullif(btrim(coalesce(el->>'source_image_url', el->>'sourceImageUrl', '')), '') as source_image_url,
      nullif(btrim(coalesce(el->>'source_image_hash', el->>'sourceImageHash', '')), '') as source_image_hash,
      coalesce(nullif(btrim(coalesce(el->>'updated_at', el->>'updatedAt', '')), '')::timestamptz, now()) as updated_at
    from jsonb_array_elements(p_items) as el
  ),
  valid_rows as (
    select *
    from parsed
    where id <> '' and name <> '' and name_norm <> ''
      and (calories > 0 or protein > 0 or carbs > 0 or fat > 0)
  ),
  deduped as (
    select distinct on (id) *
    from valid_rows
    order by id, updated_at desc
  ),
  upserted as (
    insert into public.food_catalog_items as t (
      id, name, name_norm, brand, category, barcode,
      calories, protein, carbs, fat, units,
      source, source_site_id, source_site_name, source_url,
      source_lastmod, content_hash, source_image_url, source_image_hash,
      image_status, updated_at
    )
    select
      d.id, d.name, d.name_norm, d.brand, d.category, d.barcode,
      d.calories, d.protein, d.carbs, d.fat, d.units,
      d.source, d.source_site_id, d.source_site_name, d.source_url,
      d.source_lastmod, d.content_hash, d.source_image_url, d.source_image_hash,
      case when d.source_image_hash is not null then 'pending' else 'none' end,
      d.updated_at
    from deduped d
    on conflict (id) do update set
      name = excluded.name,
      name_norm = excluded.name_norm,
      brand = coalesce(nullif(excluded.brand, ''), t.brand),
      category = case when coalesce(btrim(excluded.category), '') <> '' then excluded.category else t.category end,
      barcode = coalesce(nullif(excluded.barcode, ''), t.barcode),
      calories = excluded.calories,
      protein = excluded.protein,
      carbs = excluded.carbs,
      fat = excluded.fat,
      units = case
        when jsonb_typeof(excluded.units) = 'array' and exists (
          select 1 from jsonb_array_elements(excluded.units) u where coalesce((u->>'grams')::numeric, 100) <> 100
        ) then excluded.units
        when not (jsonb_typeof(t.units) = 'array' and jsonb_array_length(t.units) > 0) then excluded.units
        else t.units
      end,
      source = excluded.source,
      source_site_id = coalesce(excluded.source_site_id, t.source_site_id),
      source_site_name = coalesce(excluded.source_site_name, t.source_site_name),
      source_url = coalesce(excluded.source_url, t.source_url),
      source_lastmod = coalesce(excluded.source_lastmod, t.source_lastmod),
      content_hash = excluded.content_hash,
      source_image_url = case
        when t.image_status <> 'disabled' and excluded.source_image_url is not null
          then excluded.source_image_url
        else t.source_image_url
      end,
      source_image_hash = case
        when t.image_status <> 'disabled' and excluded.source_image_hash is not null
          then excluded.source_image_hash
        else t.source_image_hash
      end,
      image_status = case
        when t.image_status = 'disabled' then 'disabled'
        when excluded.source_image_hash is not null
          and t.source_image_hash is distinct from excluded.source_image_hash then 'pending'
        when t.image_url is not null and t.image_status = 'synced' then 'synced'
        when excluded.source_image_hash is not null and t.image_url is null and t.image_status = 'none' then 'pending'
        else t.image_status
      end,
      image_attempts = case
        when t.image_status <> 'disabled'
          and excluded.source_image_hash is not null
          and t.source_image_hash is distinct from excluded.source_image_hash then 0
        else t.image_attempts
      end,
      image_url = t.image_url,
      pick_count = t.pick_count,
      updated_at = now()
    where (
      t.content_hash is distinct from excluded.content_hash
      or (
        t.image_status <> 'disabled'
        and excluded.source_image_hash is not null
        and t.source_image_hash is distinct from excluded.source_image_hash
      )
      or (excluded.source_lastmod is not null and t.source_lastmod is distinct from excluded.source_lastmod)
      or (t.image_status = 'none' and excluded.source_image_hash is not null and t.image_url is null)
    )
    returning (xmax = 0) as was_inserted, image_status
  )
  select
    count(*) filter (where was_inserted)::integer,
    count(*) filter (where not was_inserted)::integer,
    count(*) filter (where image_status = 'pending')::integer
  into v_inserted, v_updated, v_queued_images
  from upserted;

  return jsonb_build_object(
    'total', v_total,
    'inserted', coalesce(v_inserted, 0),
    'updated', coalesce(v_updated, 0),
    'skipped_unchanged', greatest(0, v_total - coalesce(v_inserted, 0) - coalesce(v_updated, 0)),
    'queued_images', coalesce(v_queued_images, 0)
  );
end;
$$;

-- 6. Upgrade get_food_catalog_coverage_stats with R2 Image & Completeness counters
drop function if exists public.get_food_catalog_coverage_stats();
create or replace function public.get_food_catalog_coverage_stats()
returns table (
  total_count bigint,
  embedded_count bigint,
  with_brand_count bigint,
  with_barcode_count bigint,
  with_package_units_count bigint,
  with_image_count bigint,
  pending_image_count bigint,
  failed_image_count bigint,
  complete_items_count bigint
)
language sql
stable
security definer
set search_path = public, extensions
as $$
  select
    count(*)::bigint as total_count,
    count(embedding)::bigint as embedded_count,
    count(*) filter (where coalesce(btrim(brand), '') <> '')::bigint as with_brand_count,
    count(*) filter (where coalesce(btrim(barcode), '') <> '')::bigint as with_barcode_count,
    count(*) filter (
      where exists (
        select 1
        from jsonb_array_elements(coalesce(units, '[]'::jsonb)) u
        where coalesce((u->>'grams')::numeric, 100) <> 100
      )
    )::bigint as with_package_units_count,
    count(*) filter (where image_status = 'synced' and coalesce(btrim(image_url), '') <> '')::bigint as with_image_count,
    count(*) filter (where image_status = 'pending' and coalesce(btrim(source_image_url), '') <> '' and image_attempts < 3)::bigint as pending_image_count,
    count(*) filter (where image_status = 'failed' or (image_status = 'pending' and image_attempts >= 3))::bigint as failed_image_count,
    count(*) filter (where (data_completeness & 1) = 1 and ((data_completeness & 16) = 16 or source_site_id = 'moh_gov'))::bigint as complete_items_count
  from public.food_catalog_items;
$$;

-- 7. Upgrade search_food_catalog_hybrid to return image_url across all 4 query branches
drop function if exists public.search_food_catalog_hybrid(text, text, text, text, integer, text[], text, double precision);

create or replace function public.search_food_catalog_hybrid(
  q_raw text default '',
  q_norm text default '',
  source_mode text default 'all',
  source_site text default null,
  max_rows integer default 36,
  brand_terms text[] default null,
  query_embedding_text text default null,
  semantic_weight double precision default 0.0
)
returns table (
  id text,
  name text,
  brand text,
  category text,
  barcode text,
  calories numeric,
  protein numeric,
  carbs numeric,
  fat numeric,
  units jsonb,
  source text,
  source_site_id text,
  source_site_name text,
  source_url text,
  image_url text,
  updated_at timestamptz,
  pick_count integer,
  relevance_score double precision
)
language plpgsql
stable
set search_path = public, extensions
as $$
declare
  v_limit integer := least(60, greatest(1, coalesce(max_rows, 36)));
  v_raw text := btrim(coalesce(q_raw, ''));
  v_clean text;
  v_like text;
  v_tsq_text text;
  v_tsq tsquery := null;
  v_char_len integer;
  v_site text := nullif(btrim(coalesce(source_site, '')), '');
  v_mode text := coalesce(nullif(btrim(source_mode), ''), 'all');
  v_has_brand boolean := brand_terms is not null and array_length(brand_terms, 1) is not null;
  v_brand_patterns text[] := null;
  v_qvec halfvec(768) := null;
  v_sem_weight double precision := greatest(0.0, coalesce(semantic_weight, 0.0));
begin
  v_clean := btrim(
    regexp_replace(
      regexp_replace(lower(coalesce(nullif(q_norm, ''), v_raw)), '[''"`׳״\-–—,.()/\\_%:;]+', ' ', 'g'),
      '\s+',
      ' ',
      'g'
    )
  );
  v_like := replace(replace(replace(v_clean, '\', '\\'), '%', '\%'), '_', '\_');
  v_char_len := length(replace(v_clean, ' ', ''));

  if v_has_brand then
    select array_agg('%' || replace(replace(replace(lower(btrim(t)), '\', '\\'), '%', '\%'), '_', '\_') || '%')
    into v_brand_patterns
    from unnest(brand_terms) as t
    where btrim(t) <> '';
    if v_brand_patterns is null or array_length(v_brand_patterns, 1) is null then
      v_has_brand := false;
    end if;
  end if;

  if coalesce(btrim(query_embedding_text), '') <> '' and v_sem_weight > 0 then
    v_qvec := (btrim(query_embedding_text))::halfvec(768);
  end if;

  select string_agg(clean_tok || ':*', ' & ')
  into v_tsq_text
  from (
    select regexp_replace(tok, '[^a-z0-9א-ת]', '', 'g') as clean_tok
    from unnest(string_to_array(v_clean, ' ')) as t(tok)
    limit 5
  ) sub
  where clean_tok <> '';

  if v_tsq_text is not null and v_tsq_text <> '' then
    v_tsq := to_tsquery('simple', v_tsq_text);
  end if;

  -- A) Numeric Barcode Lookup (B-Tree fast path)
  if v_raw ~ '^[0-9]{6,16}$' then
    return query
    select
      f.id, f.name, f.brand, f.category, f.barcode,
      f.calories, f.protein, f.carbs, f.fat, f.units,
      f.source, f.source_site_id, f.source_site_name, f.source_url,
      f.image_url, f.updated_at, f.pick_count,
      (case
        when f.barcode = v_raw or f.id = ('shufersal-P_' || v_raw) or f.id = ('openfoodfacts-' || v_raw)
          then 150.0
        else 90.0
      end + ln(1.0 + greatest(0, f.pick_count)) * 4.0)::double precision as relevance_score
    from public.food_catalog_items f
    where
      (
        f.barcode = v_raw
        or f.id = ('shufersal-P_' || v_raw)
        or f.id = ('openfoodfacts-' || v_raw)
        or f.name_norm like ('%' || v_raw || '%')
      )
      and (v_site is null or f.source_site_id = v_site)
      and (not v_has_brand or lower(coalesce(f.brand, '')) like any(v_brand_patterns) or f.name_norm like any(v_brand_patterns))
    order by relevance_score desc, f.pick_count desc, f.updated_at desc
    limit v_limit;
    return;
  end if;

  -- B) Empty Browse Query (diversified popular + recent items)
  if v_clean = '' then
    return query
    with base as (
      select
        f.*,
        (50.0 + ln(1.0 + greatest(0, f.pick_count)) * 10.0)::double precision as base_score,
        row_number() over (
          partition by coalesce(f.source_site_id, f.source, 'other')
          order by f.pick_count desc, f.updated_at desc
        ) as site_rank
      from public.food_catalog_items f
      where
        (v_site is null or f.source_site_id = v_site)
        and (
          v_mode = 'all'
          or (v_mode = 'retail' and coalesce(f.source_site_id, '') <> 'moh_gov' and coalesce(f.source, '') <> 'moh')
          or (v_mode = 'moh_gov' and (f.source_site_id = 'moh_gov' or f.source = 'moh'))
          or (v_mode = 'openfoodfacts' and f.source_site_id = 'openfoodfacts')
        )
        and (not v_has_brand or lower(coalesce(f.brand, '')) like any(v_brand_patterns) or f.name_norm like any(v_brand_patterns))
    )
    select
      b.id, b.name, b.brand, b.category, b.barcode,
      b.calories, b.protein, b.carbs, b.fat, b.units,
      b.source, b.source_site_id, b.source_site_name, b.source_url,
      b.image_url, b.updated_at, b.pick_count,
      (b.base_score - (b.site_rank - 1) * 5.0)::double precision as relevance_score
    from base b
    order by (b.site_rank <= 5) desc, relevance_score desc, b.updated_at desc
    limit v_limit;
    return;
  end if;

  -- C) Very short query (1-2 chars)
  if v_char_len <= 2 then
    return query
    with matches as (
      select
        f.*,
        (
          case
            when f.name_norm = v_clean then 120.0
            when f.name_norm like (v_like || ' %') escape '\' then 92.0
            when f.name_norm like (v_like || '%') escape '\' then 78.0
            else 42.0
          end
          + case
              when v_tsq is not null and f.search_tsv @@ v_tsq
                then 45.0 * ts_rank_cd('{0.1, 0.2, 0.5, 1.0}'::float4[], f.search_tsv, v_tsq)
              else 0.0
            end
          + 7.0 * ln(1.0 + greatest(0, f.pick_count))
          - least(12.0, greatest(0, length(f.name_norm) - length(v_clean)) * 0.15)
        )::double precision as raw_score
      from public.food_catalog_items f
      where
        (
          (v_tsq is not null and f.search_tsv @@ v_tsq)
          or f.name_norm like (v_like || '%') escape '\'
        )
        and (v_site is null or f.source_site_id = v_site)
        and (
          v_mode = 'all'
          or (v_mode = 'retail' and coalesce(f.source_site_id, '') <> 'moh_gov' and coalesce(f.source, '') <> 'moh')
          or (v_mode = 'moh_gov' and (f.source_site_id = 'moh_gov' or f.source = 'moh'))
          or (v_mode = 'openfoodfacts' and f.source_site_id = 'openfoodfacts')
        )
        and (not v_has_brand or lower(coalesce(f.brand, '')) like any(v_brand_patterns) or f.name_norm like any(v_brand_patterns))
      limit 350
    ),
    diversified as (
      select
        m.*,
        row_number() over (
          partition by coalesce(m.source_site_id, m.source, 'other')
          order by m.raw_score desc
        ) as site_rank
      from matches m
    )
    select
      d.id, d.name, d.brand, d.category, d.barcode,
      d.calories, d.protein, d.carbs, d.fat, d.units,
      d.source, d.source_site_id, d.source_site_name, d.source_url,
      d.image_url, d.updated_at, d.pick_count,
      (d.raw_score - (d.site_rank - 1) * 4.0)::double precision as relevance_score
    from diversified d
    order by relevance_score desc
    limit v_limit;
    return;
  end if;

  -- D1) Pure Lexical Hybrid Path
  if v_qvec is null or v_sem_weight <= 0 then
    perform set_limit(0.18);

    return query
    with matches as (
      select
        f.*,
        (
          case
            when f.name_norm = v_clean then 120.0
            when f.name_norm like (v_like || ' %') escape '\' then 92.0
            when f.name_norm like (v_like || '%') escape '\' then 78.0
            when f.name_norm like ('%' || v_like || '%') escape '\' then 56.0
            else 0.0
          end
          + case
              when v_tsq is not null and f.search_tsv @@ v_tsq
                then 55.0 * ts_rank_cd('{0.1, 0.2, 0.5, 1.0}'::float4[], f.search_tsv, v_tsq)
              else 0.0
            end
          + 35.0 * coalesce(word_similarity(v_clean, f.name_norm), 0.0)
          + 7.0 * ln(1.0 + greatest(0, f.pick_count))
          - least(12.0, greatest(0, length(f.name_norm) - length(v_clean)) * 0.15)
        )::double precision as raw_score
      from public.food_catalog_items f
      where
        (
          (v_tsq is not null and f.search_tsv @@ v_tsq)
          or f.name_norm like (v_like || '%') escape '\'
          or f.name_norm % v_clean
        )
        and (v_site is null or f.source_site_id = v_site)
        and (
          v_mode = 'all'
          or (v_mode = 'retail' and coalesce(f.source_site_id, '') <> 'moh_gov' and coalesce(f.source, '') <> 'moh')
          or (v_mode = 'moh_gov' and (f.source_site_id = 'moh_gov' or f.source = 'moh'))
          or (v_mode = 'openfoodfacts' and f.source_site_id = 'openfoodfacts')
        )
        and (not v_has_brand or lower(coalesce(f.brand, '')) like any(v_brand_patterns) or f.name_norm like any(v_brand_patterns))
      limit 400
    ),
    diversified as (
      select
        m.*,
        row_number() over (
          partition by coalesce(m.source_site_id, m.source, 'other')
          order by m.raw_score desc
        ) as site_rank
      from matches m
      where m.raw_score > 6.0
    )
    select
      d.id, d.name, d.brand, d.category, d.barcode,
      d.calories, d.protein, d.carbs, d.fat, d.units,
      d.source, d.source_site_id, d.source_site_name, d.source_url,
      d.image_url, d.updated_at, d.pick_count,
      (d.raw_score - (d.site_rank - 1) * 4.5)::double precision as relevance_score
    from diversified d
    order by relevance_score desc
    limit v_limit;
    return;
  end if;

  -- D2) Semantic Hybrid RRF Path
  perform set_limit(0.18);

  return query
  with lexical_raw as (
    select
      f.id,
      (
        case
          when f.name_norm = v_clean then 120.0
          when f.name_norm like (v_like || ' %') escape '\' then 92.0
          when f.name_norm like (v_like || '%') escape '\' then 78.0
          when f.name_norm like ('%' || v_like || '%') escape '\' then 56.0
          else 0.0
        end
        + case
            when v_tsq is not null and f.search_tsv @@ v_tsq
              then 55.0 * ts_rank_cd('{0.1, 0.2, 0.5, 1.0}'::float4[], f.search_tsv, v_tsq)
            else 0.0
          end
        + 35.0 * coalesce(word_similarity(v_clean, f.name_norm), 0.0)
      )::double precision as lex_score
    from public.food_catalog_items f
    where
      (
        (v_tsq is not null and f.search_tsv @@ v_tsq)
        or f.name_norm like (v_like || '%') escape '\'
        or f.name_norm % v_clean
      )
      and (v_site is null or f.source_site_id = v_site)
      and (
        v_mode = 'all'
        or (v_mode = 'retail' and coalesce(f.source_site_id, '') <> 'moh_gov' and coalesce(f.source, '') <> 'moh')
        or (v_mode = 'moh_gov' and (f.source_site_id = 'moh_gov' or f.source = 'moh'))
        or (v_mode = 'openfoodfacts' and f.source_site_id = 'openfoodfacts')
      )
      and (not v_has_brand or lower(coalesce(f.brand, '')) like any(v_brand_patterns) or f.name_norm like any(v_brand_patterns))
    order by lex_score desc
    limit 120
  ),
  lexical_ranked as (
    select
      l.id,
      l.lex_score,
      row_number() over (order by l.lex_score desc) as lex_rank
    from lexical_raw l
    where l.lex_score > 6.0
  ),
  semantic_raw as (
    select
      f.id,
      (1.0 - (f.embedding <=> v_qvec))::double precision as sem_sim
    from public.food_catalog_items f
    where
      f.embedding is not null
      and (v_site is null or f.source_site_id = v_site)
      and (
        v_mode = 'all'
        or (v_mode = 'retail' and coalesce(f.source_site_id, '') <> 'moh_gov' and coalesce(f.source, '') <> 'moh')
        or (v_mode = 'moh_gov' and (f.source_site_id = 'moh_gov' or f.source = 'moh'))
        or (v_mode = 'openfoodfacts' and f.source_site_id = 'openfoodfacts')
      )
      and (not v_has_brand or lower(coalesce(f.brand, '')) like any(v_brand_patterns) or f.name_norm like any(v_brand_patterns))
    order by f.embedding <=> v_qvec asc
    limit 80
  ),
  semantic_ranked as (
    select
      s.id,
      s.sem_sim,
      row_number() over (order by s.sem_sim desc) as sem_rank
    from semantic_raw s
    where s.sem_sim >= 0.44
  ),
  fused as (
    select
      coalesce(lr.id, sr.id) as id,
      coalesce(lr.lex_score, 0.0) as lex_score,
      coalesce(sr.sem_sim, 0.0) as sem_sim,
      (
        (case when lr.lex_rank is not null then (1.0 / (50.0 + lr.lex_rank)) * 2200.0 else 0.0 end)
        + (case when sr.sem_rank is not null then (1.0 / (50.0 + sr.sem_rank)) * (1800.0 * v_sem_weight) else 0.0 end)
        + (case when coalesce(lr.lex_score, 0.0) >= 78.0 then 35.0 else 0.0 end)
        + (case when coalesce(sr.sem_sim, 0.0) >= 0.72 then 16.0 else 0.0 end)
      )::double precision as base_fused
    from lexical_ranked lr
    full outer join semantic_ranked sr on lr.id = sr.id
  ),
  scored as (
    select
      f.*,
      (
        fu.base_fused
        + 4.5 * ln(1.0 + greatest(0, f.pick_count))
        - least(8.0, greatest(0, length(f.name_norm) - length(v_clean)) * 0.08)
      )::double precision as combined_score,
      row_number() over (
        partition by coalesce(f.source_site_id, f.source, 'other')
        order by fu.base_fused desc, f.pick_count desc
      ) as site_rank
    from fused fu
    join public.food_catalog_items f on f.id = fu.id
  )
  select
    sc.id, sc.name, sc.brand, sc.category, sc.barcode,
    sc.calories, sc.protein, sc.carbs, sc.fat, sc.units,
    sc.source, sc.source_site_id, sc.source_site_name, sc.source_url,
    sc.image_url, sc.updated_at, sc.pick_count,
    (sc.combined_score - (sc.site_rank - 1) * 3.5)::double precision as relevance_score
  from scored sc
  order by relevance_score desc
  limit v_limit;
end;
$$;

-- Permissions
revoke all on function public.acquire_scraper_checkpoint_lease(text, text, integer) from public, anon, authenticated;
grant execute on function public.acquire_scraper_checkpoint_lease(text, text, integer) to service_role;

revoke all on function public.release_scraper_checkpoint_lease(text, text) from public, anon, authenticated;
grant execute on function public.release_scraper_checkpoint_lease(text, text) to service_role;

revoke all on function public.upsert_food_catalog_batch(jsonb) from public, anon, authenticated;
grant execute on function public.upsert_food_catalog_batch(jsonb) to service_role;

revoke all on function public.record_user_food_history_batch(text, jsonb) from public, anon, authenticated;
grant execute on function public.record_user_food_history_batch(text, jsonb) to service_role;

grant execute on function public.get_food_catalog_coverage_stats() to service_role, anon, authenticated;
grant execute on function public.search_food_catalog_hybrid(text, text, text, text, integer, text[], text, double precision) to service_role, anon, authenticated;

notify pgrst, 'reload schema';
