-- barcode_identities: barcode + product name even when we have NO nutrition values.
-- Fed by scrapers (skipped items), the Open Food Facts dump and live lookups.
-- Used to (a) feed the web-grounded AI lookup with a known name and (b) find similar products by name.
-- Idempotent: safe to run more than once.

create extension if not exists pg_trgm;

create table if not exists public.barcode_identities (
  barcode text primary key check (barcode ~ '^[0-9]{13,14}$'),
  name text not null check (char_length(name) between 2 and 200),
  name_norm text not null default '',
  brand text,
  size_text text,
  image_url text,
  source_url text,
  sources text[] not null default '{}',
  seen_count integer not null default 1,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create index if not exists barcode_identities_name_trgm_idx
  on public.barcode_identities using gin (name_norm gin_trgm_ops);

alter table public.barcode_identities enable row level security;
revoke all on public.barcode_identities from anon, authenticated;

-- Batch upsert. Input: jsonb array of {barcode,name,brand,size_text,image_url,source_url,source}.
-- Keeps the first name seen, fills empty fields, appends distinct sources.
-- Rows touched in the last 12 hours are left alone (keeps repeated nightly runs cheap).
create or replace function public.upsert_barcode_identities(p_items jsonb)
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
    select distinct on (r.barcode)
      r.barcode,
      btrim(r.name) as name,
      lower(btrim(r.name)) as name_norm,
      nullif(btrim(coalesce(r.brand, '')), '') as brand,
      nullif(btrim(coalesce(r.size_text, '')), '') as size_text,
      nullif(btrim(coalesce(r.image_url, '')), '') as image_url,
      nullif(btrim(coalesce(r.source_url, '')), '') as source_url,
      nullif(btrim(coalesce(r.source, '')), '') as source
    from jsonb_to_recordset(p_items) as r(
      barcode text, name text, brand text, size_text text, image_url text, source_url text, source text
    )
    where r.barcode ~ '^[0-9]{13,14}$'
      and r.name is not null
      and char_length(btrim(r.name)) between 2 and 200
    order by r.barcode, char_length(btrim(r.name)) desc
  ),
  up as (
    insert into public.barcode_identities as t
      (barcode, name, name_norm, brand, size_text, image_url, source_url, sources)
    select barcode, name, name_norm, brand, size_text, image_url, source_url,
           case when source is null then '{}'::text[] else array[source] end
    from incoming
    on conflict (barcode) do update set
      brand = coalesce(t.brand, excluded.brand),
      size_text = coalesce(t.size_text, excluded.size_text),
      image_url = coalesce(t.image_url, excluded.image_url),
      source_url = coalesce(t.source_url, excluded.source_url),
      sources = (
        select coalesce(array_agg(distinct s), '{}'::text[])
        from unnest(t.sources || excluded.sources) as s
      ),
      seen_count = t.seen_count + 1,
      last_seen_at = now()
    where t.last_seen_at < now() - interval '12 hours'
    returning 1
  )
  select count(*) into affected from up;

  return affected;
end;
$$;

revoke all on function public.upsert_barcode_identities(jsonb) from public, anon, authenticated;
grant execute on function public.upsert_barcode_identities(jsonb) to service_role;
