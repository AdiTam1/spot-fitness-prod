-- Admin search in the merge-log card: one lowercase text column (barcode + names + brands of both sides),
-- so the card can filter with a plain ILIKE instead of digging into the jsonb snapshots on every request.
-- Generated column: it fills itself for existing rows and for new merges. Idempotent.

alter table public.catalog_merge_log
  add column if not exists search_text text generated always as (
    lower(
      coalesce(barcode, '') || ' ' ||
      coalesce(kept_snapshot -> 'item' ->> 'name', '') || ' ' ||
      coalesce(kept_snapshot -> 'item' ->> 'brand', '') || ' ' ||
      coalesce(dropped_snapshot -> 'item' ->> 'name', '') || ' ' ||
      coalesce(dropped_snapshot -> 'item' ->> 'brand', '')
    )
  ) stored;
