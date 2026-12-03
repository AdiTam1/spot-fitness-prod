-- Review state of AI-resolved products (ai_barcode_products).
-- A candidate whose values fail the plausibility checks is no longer thrown away: it is stored as
-- review_status = 'flagged' (shown to users with an "invalid values" badge, not addable) until an admin
-- approves it, edits it, or blocks it ('blocked' = hidden from every user). Idempotent.

alter table public.ai_barcode_products
  add column if not exists review_status text check (review_status in ('flagged', 'blocked'));
alter table public.ai_barcode_products add column if not exists review_reason text;
alter table public.ai_barcode_products add column if not exists reviewed_by text;
alter table public.ai_barcode_products add column if not exists reviewed_at timestamptz;

create index if not exists idx_ai_barcode_products_review
  on public.ai_barcode_products (created_at desc)
  where review_status = 'flagged';
