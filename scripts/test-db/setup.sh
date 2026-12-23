#!/usr/bin/env bash
# Builds a disposable Postgres database that mimics the Supabase roles/grants, then applies
# supabase/schema.sql and every migration in order. For DB integration tests only.
#
# Usage:  PGHOST=/tmp PGPORT=54329 PGUSER=postgres scripts/test-db/setup.sh [dbname]
# The database name MUST contain "test"; an existing database with that name is dropped.
# Requires: a running Postgres (>= 14) with the pg_trgm and pgvector extensions installed.
# Note: semantic search migrations need pgvector >= 0.7 (halfvec); with older versions those two
# statements fail and are reported, everything else is still applied.
set -u
DB="${1:-spot_test}"
case "$DB" in *test*) ;; *) echo "refusing: database name must contain 'test'" >&2; exit 1;; esac
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
P=(psql -q -v ON_ERROR_STOP=1)

psql -q -d postgres -c "drop database if exists \"$DB\"" -c "create database \"$DB\"" || exit 1
"${P[@]}" -d "$DB" <<'SQL' || exit 1
-- Supabase-style roles (global objects: ignore "already exists")
do $$ begin
  if not exists (select 1 from pg_roles where rolname='anon') then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
  if not exists (select 1 from pg_roles where rolname='authenticator') then create role authenticator noinherit login; end if;
end $$;
create schema if not exists extensions;
create extension if not exists pg_trgm with schema extensions;
-- pgvector is optional here: without it only the semantic-search migration fails (see docs/WORKFLOWS.md)
do $$ begin create extension if not exists vector with schema extensions; exception when others then raise notice 'pgvector not installed: semantic search untested'; end $$;
grant usage on schema public, extensions to anon, authenticated, service_role;
-- Supabase grants ALL on every new public object to these roles by default
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
SQL
psql -q -d "$DB" -c "alter database \"$DB\" set search_path = public, extensions" >/dev/null

FILES=(
  supabase/schema.sql
  supabase/migrations/20261125_food_search_and_history.sql
  supabase/migrations/20261126_semantic_food_search.sql
  supabase/migrations/20261125_telemetry.sql
  supabase/migrations/20261125_ai_monitoring_rpc.sql
  supabase/migrations/20261126_ai_conversation_traces.sql
  supabase/migrations/20261126_role_rate_limits.sql
  supabase/migrations/20261128_catalog_images_and_sync.sql
  supabase/migrations/20261128_hardening_and_cas.sql
  supabase/migrations/20261129_lock_down_rls.sql
  supabase/migrations/20261201_ai_barcode_products.sql
  supabase/migrations/20261201_ai_usage_events.sql
  supabase/migrations/20261202_barcode_identities.sql
  supabase/migrations/20261203_ai_product_review.sql
  supabase/migrations/20261204_grounding_row_blocks.sql
  supabase/migrations/20261205_rate_limit_refund.sql
  supabase/migrations/20261203_food_catalog_details.sql
  supabase/migrations/20261204_catalog_review_queue.sql
  supabase/migrations/20261206_catalog_merge_log.sql
  supabase/migrations/20261207_catalog_merge_log_search.sql
  supabase/migrations/20261208_trainee_logs_window.sql
  supabase/migrations/20261209_coach_alert_queue.sql
  supabase/migrations/20261210_trainee_saved_meal_texts.sql
  supabase/migrations/20261218_trainee_ai_context.sql
  supabase/migrations/20261218_trainee_logged_foods.sql
  supabase/migrations/20261219_logged_foods_delta.sql
  supabase/migrations/20261220_admin_verified_catalog.sql
  supabase/migrations/20261223_roster_rows_window.sql
)
for f in "${FILES[@]}"; do
  out=$(PGOPTIONS="-c search_path=public,extensions" "${P[@]}" -d "$DB" -f "$ROOT/$f" 2>&1) \
    && echo "ok      $f" || echo "FAILED  $f: $(echo "$out" | grep -m1 -iE 'error')"
done
echo "database '$DB' ready"
