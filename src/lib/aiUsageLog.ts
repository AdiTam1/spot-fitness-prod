import { waitUntil } from '@vercel/functions';
import { estimateAiCostUsd } from '@/lib/aiPricing';
import { aiRequestContext } from '@/lib/aiUsageContext';
import { sanitizeTelemetryMetadata } from '@/lib/telemetry/redact';
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * One row per call to an AI model (generate / embed / web-grounded), from every module of the app:
 * tokens, web-search queries, latency, outcome, and who/what triggered it. Feeds the admin
 * "עלויות AI" tab. Recording never throws and never delays a response.
 */

export type AiCallKind = 'generate' | 'embed' | 'grounded';

export interface AiUsageEventInput {
  /** Explicit module name; when omitted it is derived from the request the call happens in. */
  module?: string;
  kind: AiCallKind;
  model: string;
  ok: boolean;
  errorKind?: string;
  durationMs: number;
  inputTokens?: number;
  outputTokens?: number;
  thinkingTokens?: number;
  /** Tokens of tool results (web search content) fed back into the model. */
  toolTokens?: number;
  cachedTokens?: number;
  searchQueries?: number;
  /** True when token counts are our own estimate (the API reported none). */
  estimated?: boolean;
  /** Free-form per-call details (HTTP status, search queries, finish reason ...); kept small. */
  detail?: Record<string, unknown>;
  actorId?: string;
  actorRole?: string;
  requestId?: string;
}

interface StoredEvent {
  at: number;
  module: string;
  kind: string;
  model: string;
  ok: boolean;
  errorKind: string | null;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  toolTokens: number;
  cachedTokens: number;
  searchQueries: number;
  estimated: boolean;
  detail: Record<string, unknown> | null;
  actorId: string | null;
  actorRole: string | null;
  requestId: string | null;
}

/** Aggregated by day (Asia/Jerusalem) x module x model x kind. */
export interface AiUsageRow {
  day: string;
  module: string;
  model: string;
  kind: string;
  calls: number;
  okCalls: number;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  toolTokens: number;
  searchQueries: number;
  groundedCalls: number;
  estimatedCalls: number;
  durationMsSum: number;
}

/** Aggregated by actor x model x kind. */
export interface AiUsageActorRow {
  actorId: string;
  actorRole: string;
  model: string;
  kind: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  toolTokens: number;
  searchQueries: number;
  groundedCalls: number;
}

export interface AiUsageStats {
  source: 'db' | 'memory' | 'setup_required';
  rows: AiUsageRow[];
  byActor: AiUsageActorRow[];
}

const MEMORY_CAP = 5000;
const g = globalThis as typeof globalThis & { __spotAiUsageBuf?: StoredEvent[] };
function buf(): StoredEvent[] {
  if (!g.__spotAiUsageBuf) g.__spotAiUsageBuf = [];
  return g.__spotAiUsageBuf;
}
export function resetAiUsageForTests(): void {
  g.__spotAiUsageBuf = [];
  tableMissing = false;
}

let tableMissing = false;

/**
 * The DB client, or null when there is no service-role access. Loaded lazily: geminiClient.ts (which
 * records usage) is itself imported by supabase.ts through foodSemanticEngine, so a static import here
 * would be a cycle.
 */
async function getDb(): Promise<SupabaseClient | null> {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()) return null;
  const mod = await import('@/lib/supabase');
  return mod.isSupabaseConfigured ? mod.supabase : null;
}

function isMissingSchema(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const msg = String(err.message || '').toLowerCase();
  return (
    err.code === '42P01' ||
    err.code === 'PGRST205' ||
    err.code === 'PGRST202' ||
    msg.includes('does not exist') ||
    msg.includes('schema cache')
  );
}

const ROUTE_MODULES: Record<string, string> = {
  '/api/ai/analyze-meal': 'analyze_meal',
  '/api/ai/recommend-meal': 'recommend_meal',
  '/api/food/search': 'food_search',
  '/api/food/ai-lookup': 'ai_lookup',
  '/api/food/density': 'food_density',
  '/api/food/enrich': 'food_enrich',
  '/api/admin/scrapers': 'admin_scrapers',
  '/api/cron/scrapers': 'cron_scrapers',
};

export function moduleFromRoute(routePattern?: string, actionName?: string): string {
  if (routePattern && ROUTE_MODULES[routePattern]) return ROUTE_MODULES[routePattern];
  if (routePattern) return routePattern.replace(/^\/api\//, '').replace(/[^a-z0-9]+/gi, '_').slice(0, 40) || 'other';
  return actionName ? actionName.slice(0, 40) : 'background';
}

const int = (v: number | undefined): number => (Number.isFinite(v) ? Math.max(0, Math.round(v as number)) : 0);

function normalize(e: AiUsageEventInput): StoredEvent {
  const snap = aiRequestContext.getStore()?.snapshot();
  return {
    at: Date.now(),
    module: (e.module || moduleFromRoute(snap?.routePattern, snap?.actionName)).slice(0, 40),
    kind: e.kind,
    model: String(e.model || 'unknown').slice(0, 60),
    ok: e.ok,
    errorKind: e.errorKind ? String(e.errorKind).slice(0, 40) : null,
    durationMs: int(e.durationMs),
    inputTokens: int(e.inputTokens),
    outputTokens: int(e.outputTokens),
    thinkingTokens: int(e.thinkingTokens),
    toolTokens: int(e.toolTokens),
    cachedTokens: int(e.cachedTokens),
    searchQueries: int(e.searchQueries),
    estimated: Boolean(e.estimated),
    detail: e.detail ? sanitizeTelemetryMetadata(e.detail, 1200) : null,
    actorId: (e.actorId ?? snap?.actorId)?.slice(0, 80) ?? null,
    actorRole: (e.actorRole ?? snap?.actorRole)?.slice(0, 20) ?? null,
    requestId: (e.requestId ?? snap?.requestId)?.slice(0, 64) ?? null,
  };
}

function pushMemory(ev: StoredEvent): void {
  const b = buf();
  b.push(ev);
  if (b.length > MEMORY_CAP) b.splice(0, b.length - MEMORY_CAP);
}

/** Fire-and-forget. Never throws, never blocks the caller. */
export function recordAiUsage(input: AiUsageEventInput): void {
  let ev: StoredEvent;
  try {
    ev = normalize(input);
  } catch {
    return;
  }
  const task = (async () => {
    const db = tableMissing ? null : await getDb();
    if (db) {
      const { error } = await db.from('ai_usage_events').insert({
        module: ev.module,
        kind: ev.kind,
        model: ev.model,
        ok: ev.ok,
        error_kind: ev.errorKind,
        duration_ms: ev.durationMs,
        input_tokens: ev.inputTokens,
        output_tokens: ev.outputTokens,
        thinking_tokens: ev.thinkingTokens,
        tool_tokens: ev.toolTokens,
        cached_tokens: ev.cachedTokens,
        search_queries: ev.searchQueries,
        estimated: ev.estimated,
        detail: ev.detail,
        actor_id: ev.actorId,
        actor_role: ev.actorRole,
        request_id: ev.requestId,
      });
      if (!error) return;
      if (isMissingSchema(error)) tableMissing = true;
    }
    pushMemory(ev);
  })().catch(() => pushMemory(ev));
  try {
    waitUntil(task);
  } catch {
    void task;
  }
}

// ------------------------------------------------------------------ reading

const jerusalemDay = (ms: number) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' });

function groupMemory(hours: number): AiUsageStats {
  const since = Date.now() - hours * 3600_000;
  const rows = new Map<string, AiUsageRow>();
  const actors = new Map<string, AiUsageActorRow>();
  for (const e of buf()) {
    if (e.at < since) continue;
    const day = jerusalemDay(e.at);
    const rk = `${day}|${e.module}|${e.model}|${e.kind}`;
    const r =
      rows.get(rk) ??
      ({
        day, module: e.module, model: e.model, kind: e.kind,
        calls: 0, okCalls: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, toolTokens: 0,
        searchQueries: 0, groundedCalls: 0, estimatedCalls: 0, durationMsSum: 0,
      } as AiUsageRow);
    r.calls += 1;
    r.okCalls += e.ok ? 1 : 0;
    r.inputTokens += e.inputTokens;
    r.outputTokens += e.outputTokens;
    r.thinkingTokens += e.thinkingTokens;
    r.toolTokens += e.toolTokens;
    r.searchQueries += e.searchQueries;
    r.groundedCalls += e.searchQueries > 0 ? 1 : 0;
    r.estimatedCalls += e.estimated ? 1 : 0;
    r.durationMsSum += e.durationMs;
    rows.set(rk, r);

    const actorId = e.actorId || 'system';
    const ak = `${actorId}|${e.model}|${e.kind}`;
    const a =
      actors.get(ak) ??
      ({
        actorId, actorRole: e.actorRole || 'system', model: e.model, kind: e.kind,
        calls: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, toolTokens: 0,
        searchQueries: 0, groundedCalls: 0,
      } as AiUsageActorRow);
    a.calls += 1;
    a.inputTokens += e.inputTokens;
    a.outputTokens += e.outputTokens;
    a.thinkingTokens += e.thinkingTokens;
    a.toolTokens += e.toolTokens;
    a.searchQueries += e.searchQueries;
    a.groundedCalls += e.searchQueries > 0 ? 1 : 0;
    actors.set(ak, a);
  }
  return { source: 'memory', rows: Array.from(rows.values()), byActor: Array.from(actors.values()) };
}

export async function loadAiUsageStats(hours: number): Promise<AiUsageStats> {
  const h = Math.max(1, Math.min(24 * 90, Math.round(hours) || 168));
  const db = tableMissing ? null : await getDb();
  if (db) {
    const { data, error } = await db.rpc('get_ai_usage_stats', { p_hours: h });
    if (!error && data && typeof data === 'object') {
      const d = data as { rows?: AiUsageRow[]; byActor?: AiUsageActorRow[] };
      return { source: 'db', rows: Array.isArray(d.rows) ? d.rows : [], byActor: Array.isArray(d.byActor) ? d.byActor : [] };
    }
    if (isMissingSchema(error)) {
      tableMissing = true;
      return { source: 'setup_required', rows: [], byActor: [] };
    }
    if (error) throw new Error(error.message);
  }
  return groupMemory(h);
}

export interface AiUsageRecentEvent {
  at: string;
  module: string;
  kind: string;
  model: string;
  ok: boolean;
  errorKind: string | null;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  toolTokens: number;
  searchQueries: number;
  estimated: boolean;
  detail: Record<string, unknown> | null;
  actorId: string | null;
  actorRole: string | null;
  requestId: string | null;
  costUsd: number;
}

/** The latest calls, newest first, with full per-call detail (for the admin "calls log"). */
export async function loadRecentAiEvents(limit = 30, module?: string): Promise<AiUsageRecentEvent[]> {
  const n = Math.max(1, Math.min(100, Math.round(limit) || 30));
  const withCost = (e: Omit<AiUsageRecentEvent, 'costUsd'>): AiUsageRecentEvent => ({
    ...e,
    costUsd: estimateAiCostUsd({
      model: e.model,
      kind: e.kind,
      inputTokens: e.inputTokens,
      outputTokens: e.outputTokens,
      thinkingTokens: e.thinkingTokens,
      toolTokens: e.toolTokens,
      searchQueries: e.searchQueries,
      groundedCalls: e.searchQueries > 0 ? 1 : 0,
    }).totalUsd,
  });

  const db = tableMissing ? null : await getDb();
  if (db) {
    let q = db
      .from('ai_usage_events')
      .select(
        'created_at, module, kind, model, ok, error_kind, duration_ms, input_tokens, output_tokens, thinking_tokens, tool_tokens, search_queries, estimated, detail, actor_id, actor_role, request_id'
      )
      .order('created_at', { ascending: false })
      .limit(n);
    if (module) q = q.eq('module', module);
    const { data, error } = await q;
    if (!error && Array.isArray(data)) {
      return data.map((r: Record<string, unknown>) =>
        withCost({
          at: String(r.created_at),
          module: String(r.module),
          kind: String(r.kind),
          model: String(r.model),
          ok: Boolean(r.ok),
          errorKind: r.error_kind ? String(r.error_kind) : null,
          durationMs: Number(r.duration_ms) || 0,
          inputTokens: Number(r.input_tokens) || 0,
          outputTokens: Number(r.output_tokens) || 0,
          thinkingTokens: Number(r.thinking_tokens) || 0,
          toolTokens: Number(r.tool_tokens) || 0,
          searchQueries: Number(r.search_queries) || 0,
          estimated: Boolean(r.estimated),
          detail: (r.detail as Record<string, unknown> | null) ?? null,
          actorId: r.actor_id ? String(r.actor_id) : null,
          actorRole: r.actor_role ? String(r.actor_role) : null,
          requestId: r.request_id ? String(r.request_id) : null,
        })
      );
    }
    if (isMissingSchema(error)) tableMissing = true;
  }
  return buf()
    .filter((e) => !module || e.module === module)
    .slice(-n)
    .reverse()
    .map((e) => withCost({ ...e, at: new Date(e.at).toISOString() }));
}

// ------------------------------------------------------------------ summary with estimated cost

export interface AiUsageCostLine {
  key: string;
  calls: number;
  failedCalls: number;
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  toolTokens: number;
  searchQueries: number;
  costUsd: number;
  avgMs: number;
}

export interface AiUsageSummary {
  windowHours: number;
  source: AiUsageStats['source'];
  totals: AiUsageCostLine & { estimatedTokenCalls: number; assumedPriceCalls: number };
  byModule: AiUsageCostLine[];
  byModel: AiUsageCostLine[];
  byDay: AiUsageCostLine[];
  byActor: Array<AiUsageCostLine & { role: string }>;
}

const emptyLine = (key: string): AiUsageCostLine => ({
  key, calls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0, thinkingTokens: 0, toolTokens: 0,
  searchQueries: 0, costUsd: 0, avgMs: 0,
});

export function summarizeAiUsage(stats: AiUsageStats, windowHours: number): AiUsageSummary {
  const byModule = new Map<string, AiUsageCostLine & { ms: number }>();
  const byModel = new Map<string, AiUsageCostLine & { ms: number }>();
  const byDay = new Map<string, AiUsageCostLine & { ms: number }>();
  const totals = { ...emptyLine('total'), estimatedTokenCalls: 0, assumedPriceCalls: 0, ms: 0 };

  const add = (m: Map<string, AiUsageCostLine & { ms: number }>, key: string, r: AiUsageRow, cost: number) => {
    const l = m.get(key) ?? { ...emptyLine(key), ms: 0 };
    l.calls += r.calls;
    l.failedCalls += r.calls - r.okCalls;
    l.inputTokens += r.inputTokens;
    l.outputTokens += r.outputTokens;
    l.thinkingTokens += r.thinkingTokens;
    l.toolTokens += r.toolTokens;
    l.searchQueries += r.searchQueries;
    l.costUsd += cost;
    l.ms += r.durationMsSum;
    m.set(key, l);
  };

  for (const r of stats.rows) {
    const c = estimateAiCostUsd(r);
    add(byModule, r.module, r, c.totalUsd);
    add(byModel, r.model, r, c.totalUsd);
    add(byDay, r.day, r, c.totalUsd);
    add(new Map([['total', totals]]), 'total', r, c.totalUsd);
    totals.estimatedTokenCalls += r.estimatedCalls;
    if (c.assumedPrice) totals.assumedPriceCalls += r.calls;
  }

  const actors = new Map<string, AiUsageCostLine & { ms: number; role: string }>();
  for (const a of stats.byActor) {
    const c = estimateAiCostUsd(a);
    const l = actors.get(a.actorId) ?? { ...emptyLine(a.actorId), ms: 0, role: a.actorRole };
    l.calls += a.calls;
    l.inputTokens += a.inputTokens;
    l.outputTokens += a.outputTokens;
    l.thinkingTokens += a.thinkingTokens;
    l.toolTokens += a.toolTokens;
    l.searchQueries += a.searchQueries;
    l.costUsd += c.totalUsd;
    actors.set(a.actorId, l);
  }

  const fin = <T extends AiUsageCostLine & { ms: number }>(l: T): AiUsageCostLine & Record<string, unknown> => {
    const { ms, ...rest } = l as T & { ms: number };
    return { ...rest, avgMs: l.calls > 0 ? Math.round(ms / l.calls) : 0 };
  };
  const byCost = (a: AiUsageCostLine, b: AiUsageCostLine) => b.costUsd - a.costUsd || b.calls - a.calls;

  return {
    windowHours,
    source: stats.source,
    totals: { ...(fin(totals) as AiUsageCostLine), estimatedTokenCalls: totals.estimatedTokenCalls, assumedPriceCalls: totals.assumedPriceCalls },
    byModule: Array.from(byModule.values()).map(fin).sort(byCost) as AiUsageCostLine[],
    byModel: Array.from(byModel.values()).map(fin).sort(byCost) as AiUsageCostLine[],
    byDay: Array.from(byDay.values()).map(fin).sort((a, b) => a.key.localeCompare(b.key)) as AiUsageCostLine[],
    byActor: Array.from(actors.values())
      .map((l) => ({ ...(fin(l) as AiUsageCostLine), role: l.role }))
      .sort(byCost)
      .slice(0, 15),
  };
}
