-- food_catalog_details: everything about a catalog product that is NOT one of the 4 macros kept in
-- food_catalog_items (extra nutrients, ingredients, allergens, kosher, storage, origin, size, category path ...).
-- 1:1 with food_catalog_items.id, kept in a SEPARATE table so the hot search table stays narrow
-- (search never reads this; only a product-detail view would). First feeder: Foodiepedia local pull.
-- Idempotent: safe to run more than once.

create table if not exists public.food_catalog_details (
  catalog_id text primary key,
  source_site_id text not null,
  source_url text,
  barcode text,
  brand text,
  manufacturer text,
  origin_country text,
  kosher text,
  storage text,
  size_text text,
  size_grams numeric,
  category_path text[] not null default '{}',
  ingredients text,
  allergens_contain text[] not null default '{}',
  allergens_may_contain text[] not null default '{}',
  -- every per-100g nutrient as {"sugar_g":2.6,"sodium_mg":150,...}; unknown labels keep their Hebrew name
  nutrients jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create index if not exists food_catalog_details_barcode_idx
  on public.food_catalog_details (barcode) where barcode is not null;
create index if not exists food_catalog_details_source_idx
  on public.food_catalog_details (source_site_id);

alter table public.food_catalog_details enable row level security;
revoke all on public.food_catalog_details from anon, authenticated;

-- Batch upsert. Input: jsonb array of objects with the camelCase keys the importer sends.
-- Newer scrape wins for every provided field; absent fields never erase stored values.
create or replace function public.upsert_food_catalog_details(p_items jsonb)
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
    select distinct on (r."catalogId")
      r."catalogId" as catalog_id,
      r."sourceSiteId" as source_site_id,
      nullif(btrim(coalesce(r."sourceUrl", '')), '') as source_url,
      nullif(btrim(coalesce(r.barcode, '')), '') as barcode,
      nullif(btrim(coalesce(r.brand, '')), '') as brand,
      nullif(btrim(coalesce(r.manufacturer, '')), '') as manufacturer,
      nullif(btrim(coalesce(r."originCountry", '')), '') as origin_country,
      nullif(btrim(coalesce(r.kosher, '')), '') as kosher,
      nullif(btrim(coalesce(r.storage, '')), '') as storage,
      nullif(btrim(coalesce(r."sizeText", '')), '') as size_text,
      r."sizeGrams" as size_grams,
      coalesce(array(select jsonb_array_elements_text(r."categoryPath")), '{}'::text[]) as category_path,
      nullif(btrim(coalesce(r.ingredients, '')), '') as ingredients,
      coalesce(array(select jsonb_array_elements_text(r."allergensContain")), '{}'::text[]) as allergens_contain,
      coalesce(array(select jsonb_array_elements_text(r."allergensMayContain")), '{}'::text[]) as allergens_may_contain,
      coalesce(r.nutrients, '{}'::jsonb) as nutrients
    from jsonb_to_recordset(p_items) as r(
      "catalogId" text, "sourceSiteId" text, "sourceUrl" text, barcode text, brand text, manufacturer text,
      "originCountry" text, kosher text, storage text, "sizeText" text, "sizeGrams" numeric,
      "categoryPath" jsonb, ingredients text, "allergensContain" jsonb, "allergensMayContain" jsonb, nutrients jsonb
    )
    where r."catalogId" is not null and r."sourceSiteId" is not null
    order by r."catalogId"
  ),
  up as (
    insert into public.food_catalog_details as t
      (catalog_id, source_site_id, source_url, barcode, brand, manufacturer, origin_country, kosher, storage,
       size_text, size_grams, category_path, ingredients, allergens_contain, allergens_may_contain, nutrients)
    select * from incoming
    on conflict (catalog_id) do update set
      source_site_id = excluded.source_site_id,
      source_url = coalesce(excluded.source_url, t.source_url),
      barcode = coalesce(excluded.barcode, t.barcode),
      brand = coalesce(excluded.brand, t.brand),
      manufacturer = coalesce(excluded.manufacturer, t.manufacturer),
      origin_country = coalesce(excluded.origin_country, t.origin_country),
      kosher = coalesce(excluded.kosher, t.kosher),
      storage = coalesce(excluded.storage, t.storage),
      size_text = coalesce(excluded.size_text, t.size_text),
      size_grams = coalesce(excluded.size_grams, t.size_grams),
      category_path = case when cardinality(excluded.category_path) > 0 then excluded.category_path else t.category_path end,
      ingredients = coalesce(excluded.ingredients, t.ingredients),
      allergens_contain = case when cardinality(excluded.allergens_contain) > 0 then excluded.allergens_contain else t.allergens_contain end,
      allergens_may_contain = case when cardinality(excluded.allergens_may_contain) > 0 then excluded.allergens_may_contain else t.allergens_may_contain end,
      nutrients = t.nutrients || excluded.nutrients,
      updated_at = now()
    returning 1
  )
  select count(*) into affected from up;

  return affected;
end;
$$;

revoke all on function public.upsert_food_catalog_details(jsonb) from public, anon, authenticated;
