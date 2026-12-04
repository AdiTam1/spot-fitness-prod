-- catalog_merge_log: every time the Foodiepedia importer folds a price-page product (has a barcode) into the
-- matching /product/ row, it records both original rows here, so an admin can review the merge and undo it.
-- status: applied (waiting for a look) / confirmed (admin agrees) / undone (restored; the importer will not merge that pair again).
-- Idempotent: safe to run more than once.

create table if not exists public.catalog_merge_log (
  id text primary key,                       -- '<kept_id>|<dropped_id>'
  kept_id text not null,                     -- the /product/ row that received the barcode
  dropped_id text not null,                  -- the price-page product that was not inserted as its own row
  barcode text not null,
  kept_snapshot jsonb not null,              -- {item, details} of the kept row BEFORE the merge
  dropped_snapshot jsonb not null,           -- {item, details} of the folded-in product
  status text not null default 'applied' check (status in ('applied', 'confirmed', 'undone')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  reviewed_at timestamptz,
  reviewed_by text
);

create index if not exists catalog_merge_log_status_idx
  on public.catalog_merge_log (status, created_at);

alter table public.catalog_merge_log enable row level security;
revoke all on public.catalog_merge_log from anon, authenticated;
