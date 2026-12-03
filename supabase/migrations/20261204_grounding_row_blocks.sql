-- Catalog rows an admin blocked from AI grounding (and from the AI prompt references). Idempotent.
-- A blocked row stays in food_catalog_items (search is unchanged); it just can no longer replace the model's
-- per-100 g values in AI meal analysis.
create table if not exists public.catalog_grounding_blocks (
  catalog_id text primary key,
  name text not null default '',
  reason text not null default '',
  blocked_by text not null default '',
  blocked_at timestamptz not null default now()
);

alter table public.catalog_grounding_blocks enable row level security;
revoke all on public.catalog_grounding_blocks from anon, authenticated;
