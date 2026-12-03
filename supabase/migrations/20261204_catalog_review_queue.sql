-- catalog_review_queue: products a scraper found but whose nutrition values could not be trusted
-- (wrong basis, impossible values, missing labels). An admin reviews each one in the dashboard and either
-- approves it with corrected per-100g macros (it then enters food_catalog_items) or dismisses it.
-- Source-agnostic; first feeder: Foodiepedia local pull. Idempotent: safe to run more than once.

create table if not exists public.catalog_review_queue (
  id text primary key,
  source_site_id text not null,
  source_url text,
  barcode text,
  name text not null,
  brand text,
  reason text not null,
  extracted jsonb not null default '{}'::jsonb,
  raw_rows jsonb not null default '[]'::jsonb,
  details jsonb,
  status text not null default 'pending' check (status in ('pending', 'approved', 'dismissed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by text
);

create index if not exists catalog_review_queue_status_idx
  on public.catalog_review_queue (status, source_site_id, created_at);

alter table public.catalog_review_queue enable row level security;
revoke all on public.catalog_review_queue from anon, authenticated;

-- Batch upsert. Input: jsonb array of {id, sourceSiteId, sourceUrl, barcode, name, brand, reason, extracted, rawRows, details}.
-- A row an admin already approved/dismissed is NEVER reset to pending by a later scrape.
create or replace function public.upsert_catalog_review_queue(p_items jsonb)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  affected integer := 0;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    return 0;
  end if;

  with incoming as (
    select distinct on (r.id)
      r.id,
      r."sourceSiteId" as source_site_id,
      nullif(btrim(coalesce(r."sourceUrl", '')), '') as source_url,
      nullif(btrim(coalesce(r.barcode, '')), '') as barcode,
      btrim(r.name) as name,
      nullif(btrim(coalesce(r.brand, '')), '') as brand,
      coalesce(nullif(btrim(r.reason), ''), 'unknown') as reason,
      coalesce(r.extracted, '{}'::jsonb) as extracted,
      coalesce(r."rawRows", '[]'::jsonb) as raw_rows,
      r.details
    from jsonb_to_recordset(p_items) as r(
      id text, "sourceSiteId" text, "sourceUrl" text, barcode text, name text, brand text,
      reason text, extracted jsonb, "rawRows" jsonb, details jsonb
    )
    where r.id is not null and r."sourceSiteId" is not null
      and r.name is not null and char_length(btrim(r.name)) between 2 and 200
    order by r.id
  ),
  up as (
    insert into public.catalog_review_queue as t
      (id, source_site_id, source_url, barcode, name, brand, reason, extracted, raw_rows, details)
    select * from incoming
    on conflict (id) do update set
      source_url = coalesce(excluded.source_url, t.source_url),
      barcode = coalesce(excluded.barcode, t.barcode),
      name = excluded.name,
      brand = coalesce(excluded.brand, t.brand),
      reason = excluded.reason,
      extracted = excluded.extracted,
      raw_rows = excluded.raw_rows,
      details = coalesce(excluded.details, t.details),
      updated_at = now()
    where t.status = 'pending'
    returning 1
  )
  select count(*) into affected from up;

  return affected;
end;
$$;

revoke all on function public.upsert_catalog_review_queue(jsonb) from public, anon, authenticated;
