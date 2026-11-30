-- One row per call to an AI model (generate / embed / web-grounded) from every module of the app:
-- tokens, web-search queries, latency, outcome, who/what triggered it. Feeds the admin "עלויות AI" tab.
-- Idempotent. Rows older than 90 days are removed by /api/cron/telemetry.

create table if not exists public.ai_usage_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  module text not null,                      -- analyze_meal, recommend_meal, semantic_rewrite, embed_query, embed_catalog, ai_lookup_barcode, ...
  kind text not null check (kind in ('generate', 'embed', 'grounded')),
  model text not null,
  ok boolean not null default true,
  error_kind text,
  duration_ms integer not null default 0,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  thinking_tokens integer not null default 0,
  tool_tokens integer not null default 0,    -- web-search content fed back into the model
  cached_tokens integer not null default 0,
  search_queries integer not null default 0, -- web-search queries the model ran (grounding)
  estimated boolean not null default false,  -- token counts are our estimate (API reported none)
  detail jsonb,                              -- per-call detail: http status, finish reason, web-search queries, source domains, ...
  actor_id text,
  actor_role text,
  request_id text
);

create index if not exists idx_ai_usage_events_created
  on public.ai_usage_events (created_at desc);
create index if not exists idx_ai_usage_events_module_created
  on public.ai_usage_events (module, created_at desc);

alter table public.ai_usage_events enable row level security;
revoke all on public.ai_usage_events from anon, authenticated;

-- Aggregation done inside PostgreSQL (0 egress): by day x module x model x kind, and by actor x model x kind.
create or replace function public.get_ai_usage_stats(p_hours integer default 168)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_hours integer := greatest(1, least(2160, coalesce(p_hours, 168)));
  v_since timestamptz := now() - make_interval(hours => v_hours);
  v_rows jsonb;
  v_actors jsonb;
begin
  select coalesce(jsonb_agg(to_jsonb(r)), '[]'::jsonb) into v_rows
  from (
    select
      (created_at at time zone 'Asia/Jerusalem')::date::text as "day",
      module,
      model,
      kind,
      count(*)::int as "calls",
      (count(*) filter (where ok))::int as "okCalls",
      coalesce(sum(input_tokens), 0)::bigint as "inputTokens",
      coalesce(sum(output_tokens), 0)::bigint as "outputTokens",
      coalesce(sum(thinking_tokens), 0)::bigint as "thinkingTokens",
      coalesce(sum(tool_tokens), 0)::bigint as "toolTokens",
      coalesce(sum(search_queries), 0)::bigint as "searchQueries",
      (count(*) filter (where search_queries > 0))::int as "groundedCalls",
      (count(*) filter (where estimated))::int as "estimatedCalls",
      coalesce(sum(duration_ms), 0)::bigint as "durationMsSum"
    from public.ai_usage_events
    where created_at >= v_since
    group by 1, 2, 3, 4
  ) r;

  select coalesce(jsonb_agg(to_jsonb(a)), '[]'::jsonb) into v_actors
  from (
    select
      coalesce(nullif(actor_id, ''), 'system') as "actorId",
      coalesce(nullif(max(actor_role), ''), 'system') as "actorRole",
      model,
      kind,
      count(*)::int as "calls",
      coalesce(sum(input_tokens), 0)::bigint as "inputTokens",
      coalesce(sum(output_tokens), 0)::bigint as "outputTokens",
      coalesce(sum(thinking_tokens), 0)::bigint as "thinkingTokens",
      coalesce(sum(tool_tokens), 0)::bigint as "toolTokens",
      coalesce(sum(search_queries), 0)::bigint as "searchQueries",
      (count(*) filter (where search_queries > 0))::int as "groundedCalls"
    from public.ai_usage_events
    where created_at >= v_since
    group by coalesce(nullif(actor_id, ''), 'system'), model, kind
  ) a;

  return jsonb_build_object('rows', v_rows, 'byActor', v_actors);
end;
$$;

revoke all on function public.get_ai_usage_stats(integer) from public, anon, authenticated;

notify pgrst, 'reload schema';
