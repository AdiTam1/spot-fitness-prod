-- AI-resolved products (by barcode or by text search) + lookup log (idempotent).
-- Products the AI found on the web (or estimated) for a barcode / text query that no catalog knows.
-- They are NOT in food_catalog_items until a coach/admin or 3 different users confirmed them,
-- so free-text search never shows unverified AI values.

create table if not exists public.ai_barcode_products (
  id text primary key,                       -- 'ai-<13-digit barcode>-<n>' | 'ai-q<8 hex of the query>-<n>'
  barcode text,                              -- canonical 13/14-digit GTIN (barcode lookups)
  query_key text,                            -- normalized text query (text lookups)
  name text not null,
  brand text not null default '',
  category text not null default '',
  calories numeric(6,1) not null,
  protein numeric(6,1) not null,
  carbs numeric(6,1) not null,
  fat numeric(6,1) not null,
  units jsonb not null default '[]'::jsonb,  -- [{label, grams}] tablespoon / teaspoon / unit / pack ...
  confidence text not null check (confidence in ('sourced', 'estimate')),
  source_urls jsonb not null default '[]'::jsonb,
  note text not null default '',
  model text,
  created_by text,
  confirm_user_ids text[] not null default '{}',
  trusted boolean not null default false,
  trusted_by text,                           -- 'coach:<id>' | 'users:3'
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint ai_barcode_products_key_check check (barcode is not null or query_key is not null)
);

create index if not exists idx_ai_barcode_products_barcode
  on public.ai_barcode_products (barcode) where barcode is not null;
create index if not exists idx_ai_barcode_products_query_key
  on public.ai_barcode_products (query_key) where query_key is not null;

-- One row per barcode ('<digits>') or text query ('q:<normalized>') sent to the AI:
-- lets us skip repeats (negative cache).
create table if not exists public.ai_barcode_lookups (
  lookup_key text primary key,
  status text not null check (status in ('found', 'no_data', 'error')),
  attempts integer not null default 1,
  last_attempt_at timestamptz not null default now(),
  note text
);

alter table public.ai_barcode_products enable row level security;
alter table public.ai_barcode_lookups enable row level security;
revoke all on public.ai_barcode_products from anon, authenticated;
revoke all on public.ai_barcode_lookups from anon, authenticated;

notify pgrst, 'reload schema';
