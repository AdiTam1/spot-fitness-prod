import fs from 'fs';
import path from 'path';
import {
  AiClarificationAnswer,
  AiClarificationQuestion,
  AiConversationTraceRecord,
  AiTraceForensics,
  AiTraceStepItem,
  LoggedFoodItem,
  PhotoAngleKind,
  UserRole,
  AiGroundingDecisionRecord,
} from '@/types/nutrition';
import { isSupabaseConfigured, supabase } from '@/lib/supabase';
import {
  AI_TRACE_CRASHED_CAP,
  AI_TRACE_HISTORY_CAP,
  pruneQueueInMemory,
} from '@/lib/aiTracePruning';

const HISTORY_CAP = AI_TRACE_HISTORY_CAP;
const CRASHED_CAP = AI_TRACE_CRASHED_CAP;

const LOCAL_TRACES_FILE = path.join(process.cwd(), '.data', 'spot-ai-traces.json');

interface LocalTraceStore {
  traces: AiConversationTraceRecord[];
}

function readLocalTraces(): LocalTraceStore {
  try {
    if (!fs.existsSync(LOCAL_TRACES_FILE)) return { traces: [] };
    const raw = fs.readFileSync(LOCAL_TRACES_FILE, 'utf-8');
    const parsed = JSON.parse(raw) as LocalTraceStore;
    return Array.isArray(parsed?.traces) ? parsed : { traces: [] };
  } catch {
    return { traces: [] };
  }
}

function writeLocalTraces(store: LocalTraceStore): void {
  try {
    const dir = path.dirname(LOCAL_TRACES_FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(LOCAL_TRACES_FILE, JSON.stringify(store), 'utf-8');
  } catch {
    // ignore dev fs failure
  }
}

function isMissingTraceSchema(message?: string): boolean {
  if (!message) return false;
  return /does not exist|could not find|schema cache|42P01|PGRST205|PGRST202/i.test(
    message
  );
}

export interface RecordAiTraceParams {
  id: string;
  userId: string;
  userName: string;
  userRole: UserRole;
  mealSlotId?: string;
  mealSlotName?: string;
  mealDate?: string;
  mode: string;
  queueType: 'history' | 'crashed';
  crashStage?: AiConversationTraceRecord['crashStage'];
  errorCode?: string | null;
  errorMessage?: string | null;
  durationMs?: number;
  model?: string;
  imageCount?: number;
  totalImageKB?: number;
  isSandboxReplay?: boolean;
  promptText?: string;
  activeChips?: string[];
  clarificationQuestions?: AiClarificationQuestion[];
  clarificationAnswers?: AiClarificationAnswer[];
  parsedItems?: LoggedFoodItem[];
  stepsTimeline: AiTraceStepItem[];
  rawResponseSummary?: string;
  forensics?: AiTraceForensics;
  thumbnails?: {
    hash: string;
    angle: PhotoAngleKind;
    labelProductName?: string;
    dataUrl: string;
  }[];
}

export async function recordAiConversationTrace(
  params: RecordAiTraceParams
): Promise<{ ok: boolean; setupRequired?: boolean }> {
  const createdAt = new Date().toISOString();
  const payloadObj = {
    promptText: params.promptText,
    activeChips: params.activeChips,
    clarificationQuestions: params.clarificationQuestions,
    clarificationAnswers: params.clarificationAnswers,
    parsedItems: params.parsedItems,
    stepsTimeline: params.stepsTimeline,
    rawResponseSummary: params.rawResponseSummary,
    ...(params.forensics ? { forensics: params.forensics } : {}),
  };

  if (isSupabaseConfigured && supabase) {
    try {
      const { error: rpcError } = await supabase.rpc('insert_ai_trace_with_prune', {
        p_trace: {
          id: params.id,
          createdAt,
          userId: params.userId,
          userName: params.userName,
          userRole: params.userRole,
          mealSlotId: params.mealSlotId,
          mealSlotName: params.mealSlotName,
          mealDate: params.mealDate,
          mode: params.mode,
          queueType: params.queueType,
          isSaved: false,
          reviewStatus: 'new',
          crashStage: params.crashStage || null,
          errorCode: params.errorCode || null,
          errorMessage: params.errorMessage || null,
          durationMs: params.durationMs ?? null,
          model: params.model || null,
          imageCount: params.imageCount ?? 0,
          totalImageKB: params.totalImageKB ?? 0,
          isSandboxReplay: Boolean(params.isSandboxReplay),
          payload: payloadObj,
        },
        p_media: (params.thumbnails || []).slice(0, 8),
      });

      if (!rpcError) return { ok: true };
      if (isMissingTraceSchema(rpcError.message)) {
        return { ok: false, setupRequired: true };
      }

      // Direct table insert fallback
      const { error: insertErr } = await supabase
        .from('ai_trace_conversations')
        .upsert(
          {
            id: params.id,
            created_at: createdAt,
            user_id: params.userId,
            user_name: params.userName,
            user_role: params.userRole,
            meal_slot_id: params.mealSlotId || null,
            meal_slot_name: params.mealSlotName || null,
            meal_date: params.mealDate || null,
            mode: params.mode,
            queue_type: params.queueType,
            is_saved: false,
            review_status: 'new',
            crash_stage: params.crashStage || null,
            error_code: params.errorCode || null,
            error_message: params.errorMessage || null,
            duration_ms: params.durationMs ?? null,
            model: params.model || null,
            image_count: params.imageCount ?? 0,
            total_image_kb: params.totalImageKB ?? 0,
            is_sandbox_replay: Boolean(params.isSandboxReplay),
            payload: payloadObj,
          },
          { onConflict: 'id' }
        );
      if (insertErr) {
        return { ok: false, setupRequired: isMissingTraceSchema(insertErr.message) };
      }
      if (params.thumbnails && params.thumbnails.length > 0) {
        await supabase
          .from('ai_trace_media')
          .insert(
            params.thumbnails.slice(0, 8).map((th) => ({
              trace_id: params.id,
              media_hash: th.hash,
              angle: th.angle,
              label_product_name: th.labelProductName || null,
              thumbnail_data_url: th.dataUrl,
            }))
          );
      }
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  // Local dev JSON fallback
  const store = readLocalTraces();
  const record: AiConversationTraceRecord = {
    id: params.id,
    createdAt,
    userId: params.userId,
    userName: params.userName,
    userRole: params.userRole,
    mealSlotId: params.mealSlotId,
    mealSlotName: params.mealSlotName,
    mealDate: params.mealDate,
    mode: params.mode,
    queueType: params.queueType,
    isSaved: false,
    reviewStatus: 'new',
    crashStage: params.crashStage || null,
    errorCode: params.errorCode || null,
    errorMessage: params.errorMessage || null,
    durationMs: params.durationMs,
    model: params.model,
    imageCount: params.imageCount,
    totalImageKB: params.totalImageKB,
    isSandboxReplay: params.isSandboxReplay,
    ...payloadObj,
    hasAnomalies: Boolean(params.forensics?.hasAnomalies),
    anomalyCount: params.forensics?.anomalyCount ?? 0,
    thumbnails: params.thumbnails,
  };
  const next = pruneQueueInMemory(
    [record, ...store.traces.filter((t) => t.id !== params.id)],
    params.queueType
  );
  writeLocalTraces({ traces: next });
  return { ok: true };
}

export async function listAdminAiTraces(params: {
  queueType: 'history' | 'crashed';
  userId?: string;
  search?: string;
  limit?: number;
  offset?: number;
}): Promise<{
  setupRequired?: boolean;
  traces: AiConversationTraceRecord[];
  totalCount: number;
  savedCount: number;
  cap: number;
}> {
  const cap = params.queueType === 'crashed' ? CRASHED_CAP : HISTORY_CAP;
  const limit = Math.min(100, Math.max(10, params.limit || 50));
  const offset = Math.max(0, params.offset || 0);

  if (isSupabaseConfigured && supabase) {
    let q = supabase
      .from('ai_trace_conversations')
      .select(
        'id, created_at, user_id, user_name, user_role, meal_slot_id, meal_slot_name, meal_date, mode, queue_type, is_saved, review_status, crash_stage, error_code, error_message, duration_ms, model, image_count, total_image_kb, is_sandbox_replay, prompt_text:payload->>promptText, has_anomalies:payload->forensics->>hasAnomalies, anomaly_count:payload->forensics->>anomalyCount',
        { count: 'exact' }
      )
      .eq('queue_type', params.queueType)
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1);

    if (params.userId) {
      q = q.eq('user_id', params.userId);
    }
    if (params.search) {
      const clean = params.search.replace(/[%_,()]/g, '').trim();
      if (clean) {
        q = q.or(
          `user_name.ilike.%${clean}%,meal_slot_name.ilike.%${clean}%,error_message.ilike.%${clean}%`
        );
      }
    }

    const [rowsRes, savedRes] = await Promise.all([
      q,
      supabase
        .from('ai_trace_conversations')
        .select('id', { count: 'exact', head: true })
        .eq('queue_type', params.queueType)
        .eq('is_saved', true),
    ]);

    if (rowsRes.error && isMissingTraceSchema(rowsRes.error.message)) {
      return {
        setupRequired: true,
        traces: [],
        totalCount: 0,
        savedCount: 0,
        cap,
      };
    }

    const traces: AiConversationTraceRecord[] = (rowsRes.data || []).map((r) => {
      const row = r as unknown as Record<string, unknown>;
      const promptText =
        typeof row.prompt_text === 'string' && row.prompt_text
          ? row.prompt_text
          : undefined;
      const hasAnomalies =
        row.has_anomalies === true || row.has_anomalies === 'true';
      const parsedAnomalyCount = Number(row.anomaly_count);
      const anomalyCount = Number.isFinite(parsedAnomalyCount)
        ? parsedAnomalyCount
        : hasAnomalies
        ? 1
        : 0;
      return {
        id: String(row.id),
        createdAt: String(row.created_at),
        userId: String(row.user_id),
        userName: String(row.user_name || 'משתמש'),
        userRole: (row.user_role as UserRole) || 'trainee',
        mealSlotId: row.meal_slot_id ? String(row.meal_slot_id) : undefined,
        mealSlotName: row.meal_slot_name ? String(row.meal_slot_name) : undefined,
        mealDate: row.meal_date ? String(row.meal_date) : undefined,
        mode: String(row.mode || 'analyze'),
        queueType: row.queue_type === 'crashed' ? 'crashed' : 'history',
        isSaved: Boolean(row.is_saved),
        reviewStatus: row.review_status === 'resolved' ? 'resolved' : 'new',
        crashStage: row.crash_stage as AiConversationTraceRecord['crashStage'],
        errorCode: row.error_code ? String(row.error_code) : null,
        errorMessage: row.error_message ? String(row.error_message) : null,
        durationMs: typeof row.duration_ms === 'number' ? row.duration_ms : undefined,
        model: row.model ? String(row.model) : undefined,
        imageCount: typeof row.image_count === 'number' ? row.image_count : 0,
        totalImageKB: typeof row.total_image_kb === 'number' ? row.total_image_kb : 0,
        isSandboxReplay: Boolean(row.is_sandbox_replay),
        promptText,
        hasAnomalies,
        anomalyCount,
        stepsTimeline: [],
      };
    });

    return {
      traces,
      totalCount: rowsRes.count ?? traces.length,
      savedCount: savedRes.count ?? 0,
      cap,
    };
  }

  const store = readLocalTraces();
  let matching = store.traces.filter((t) => t.queueType === params.queueType);
  if (params.userId) matching = matching.filter((t) => t.userId === params.userId);
  if (params.search) {
    const sl = params.search.toLowerCase();
    matching = matching.filter(
      (t) =>
        t.userName.toLowerCase().includes(sl) ||
        (t.mealSlotName || '').toLowerCase().includes(sl) ||
        (t.promptText || '').toLowerCase().includes(sl) ||
        (t.errorMessage || '').toLowerCase().includes(sl)
    );
  }
  matching.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const savedCount = store.traces.filter(
    (t) => t.queueType === params.queueType && t.isSaved
  ).length;
  return {
    traces: matching
      .slice(offset, offset + limit)
      .map((t) => ({
        ...t,
        hasAnomalies: Boolean(t.hasAnomalies || t.forensics?.hasAnomalies),
        anomalyCount: t.anomalyCount ?? t.forensics?.anomalyCount ?? 0,
        forensics: undefined,
        thumbnails: undefined,
      })),
    totalCount: matching.length,
    savedCount,
    cap,
  };
}

/**
 * Grounding decisions of the newest meal traces (history queue), projected server-side so no prompt, image
 * or raw answer leaves the database. Used by the admin grounding-quality report.
 */
export async function loadRecentGroundingDecisions(
  limit = 250
): Promise<{ setupRequired?: boolean; perTrace: Array<AiGroundingDecisionRecord[] | null> }> {
  if (!isSupabaseConfigured || !supabase) return { perTrace: [] };
  const { data, error } = await supabase
    .from('ai_trace_conversations')
    .select('id, decisions:payload->forensics->groundingDecisions')
    .eq('queue_type', 'history')
    .order('created_at', { ascending: false })
    .limit(Math.min(250, Math.max(1, limit)));
  if (error) {
    if (isMissingTraceSchema(error.message)) return { setupRequired: true, perTrace: [] };
    throw new Error(error.message);
  }
  return {
    perTrace: (data || []).map((r) => {
      const d = (r as unknown as { decisions?: unknown }).decisions;
      return Array.isArray(d) ? (d as AiGroundingDecisionRecord[]) : null;
    }),
  };
}

export async function getAdminAiTraceDetail(
  traceId: string
): Promise<{
  trace?: AiConversationTraceRecord;
  thumbnails: {
    hash: string;
    angle: PhotoAngleKind;
    labelProductName?: string;
    dataUrl: string;
  }[];
}> {
  if (isSupabaseConfigured && supabase) {
    const [rowRes, mediaRes] = await Promise.all([
      supabase
        .from('ai_trace_conversations')
        .select('*')
        .eq('id', traceId)
        .maybeSingle(),
      supabase
        .from('ai_trace_media')
        .select('media_hash, angle, label_product_name, thumbnail_data_url')
        .eq('trace_id', traceId),
    ]);

    const r = rowRes.data;
    const thumbnails = (mediaRes.data || []).map((m) => ({
      hash: String(m.media_hash || ''),
      angle: (m.angle as PhotoAngleKind) || 'unset',
      labelProductName: m.label_product_name
        ? String(m.label_product_name)
        : undefined,
      dataUrl: String(m.thumbnail_data_url || ''),
    }));

    if (!r) return { thumbnails };
    const payload = (r.payload || {}) as Record<string, unknown>;
    const forensics =
      payload.forensics && typeof payload.forensics === 'object'
        ? (payload.forensics as AiTraceForensics)
        : undefined;
    return {
      trace: {
        id: String(r.id),
        createdAt: String(r.created_at),
        userId: String(r.user_id),
        userName: String(r.user_name || 'משתמש'),
        userRole: (r.user_role as UserRole) || 'trainee',
        mealSlotId: r.meal_slot_id ? String(r.meal_slot_id) : undefined,
        mealSlotName: r.meal_slot_name ? String(r.meal_slot_name) : undefined,
        mealDate: r.meal_date ? String(r.meal_date) : undefined,
        mode: String(r.mode || 'analyze'),
        queueType: r.queue_type === 'crashed' ? 'crashed' : 'history',
        isSaved: Boolean(r.is_saved),
        reviewStatus: r.review_status === 'resolved' ? 'resolved' : 'new',
        crashStage: r.crash_stage as AiConversationTraceRecord['crashStage'],
        errorCode: r.error_code ? String(r.error_code) : null,
        errorMessage: r.error_message ? String(r.error_message) : null,
        durationMs: typeof r.duration_ms === 'number' ? r.duration_ms : undefined,
        model: r.model ? String(r.model) : undefined,
        imageCount: typeof r.image_count === 'number' ? r.image_count : 0,
        totalImageKB: typeof r.total_image_kb === 'number' ? r.total_image_kb : 0,
        isSandboxReplay: Boolean(r.is_sandbox_replay),
        promptText: typeof payload.promptText === 'string' ? payload.promptText : undefined,
        activeChips: Array.isArray(payload.activeChips)
          ? (payload.activeChips as string[])
          : undefined,
        clarificationQuestions: Array.isArray(payload.clarificationQuestions)
          ? (payload.clarificationQuestions as AiClarificationQuestion[])
          : undefined,
        clarificationAnswers: Array.isArray(payload.clarificationAnswers)
          ? (payload.clarificationAnswers as AiClarificationAnswer[])
          : undefined,
        parsedItems: Array.isArray(payload.parsedItems)
          ? (payload.parsedItems as LoggedFoodItem[])
          : undefined,
        stepsTimeline: Array.isArray(payload.stepsTimeline)
          ? (payload.stepsTimeline as AiTraceStepItem[])
          : [],
        rawResponseSummary:
          typeof payload.rawResponseSummary === 'string'
            ? payload.rawResponseSummary
            : undefined,
        hasAnomalies: Boolean(forensics?.hasAnomalies),
        anomalyCount: forensics?.anomalyCount ?? 0,
        forensics,
        thumbnails,
      },
      thumbnails,
    };
  }

  const store = readLocalTraces();
  const match = store.traces.find((t) => t.id === traceId);
  return {
    trace: match,
    thumbnails: match?.thumbnails || [],
  };
}

export async function updateAdminAiTraceFlags(params: {
  traceId: string;
  isSaved?: boolean;
  reviewStatus?: 'new' | 'resolved';
}): Promise<{ ok: boolean }> {
  if (isSupabaseConfigured && supabase) {
    const patch: Record<string, unknown> = {};
    if (typeof params.isSaved === 'boolean') patch.is_saved = params.isSaved;
    if (params.reviewStatus) patch.review_status = params.reviewStatus;
    if (Object.keys(patch).length === 0) return { ok: true };
    const { error } = await supabase
      .from('ai_trace_conversations')
      .update(patch)
      .eq('id', params.traceId);
    return { ok: !error };
  }

  const store = readLocalTraces();
  const next = store.traces.map((t) =>
    t.id !== params.traceId
      ? t
      : {
          ...t,
          ...(typeof params.isSaved === 'boolean' ? { isSaved: params.isSaved } : {}),
          ...(params.reviewStatus ? { reviewStatus: params.reviewStatus } : {}),
        }
  );
  writeLocalTraces({ traces: next });
  return { ok: true };
}

export interface AiTraceExportRow {
  id: string;
  createdAt: string;
  mealDate?: string;
  mealSlotId?: string;
  model?: string;
  mode?: string;
  errorCode?: string | null;
  errorMessage?: string | null;
  promptText?: string;
  parsedItems?: LoggedFoodItem[];
  rawResponseSummary?: string;
}

/**
 * Admin export helper: traces of ONE trainee for a date range, WITHOUT thumbnails and without the
 * steps timeline / forensics blobs (only the payload keys we export are projected by PostgREST).
 * Only the newest ~250 history + 100 crashed traces exist (FIFO), so older meals have no trace.
 */
export async function listAiTracesForExport(params: {
  userId: string;
  from: string;
  to: string;
  limit?: number;
}): Promise<AiTraceExportRow[]> {
  const limit = Math.min(300, Math.max(1, params.limit ?? 150));
  if (isSupabaseConfigured && supabase) {
    const { data, error } = await supabase
      .from('ai_trace_conversations')
      .select(
        'id, created_at, meal_date, meal_slot_id, model, mode, error_code, error_message, prompt_text:payload->>promptText, parsed_items:payload->parsedItems, raw:payload->>rawResponseSummary'
      )
      .eq('user_id', params.userId)
      .gte('meal_date', params.from)
      .lte('meal_date', params.to)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error || !Array.isArray(data)) return [];
    return data.map((r) => {
      const row = r as unknown as Record<string, unknown>;
      return {
        id: String(row.id),
        createdAt: String(row.created_at),
        mealDate: row.meal_date ? String(row.meal_date) : undefined,
        mealSlotId: row.meal_slot_id ? String(row.meal_slot_id) : undefined,
        model: row.model ? String(row.model) : undefined,
        mode: row.mode ? String(row.mode) : undefined,
        errorCode: row.error_code ? String(row.error_code) : null,
        errorMessage: row.error_message ? String(row.error_message) : null,
        promptText: typeof row.prompt_text === 'string' ? row.prompt_text : undefined,
        parsedItems: Array.isArray(row.parsed_items) ? (row.parsed_items as LoggedFoodItem[]) : undefined,
        rawResponseSummary: typeof row.raw === 'string' ? row.raw.slice(0, 4000) : undefined,
      };
    });
  }
  return readLocalTraces()
    .traces.filter(
      (t) => t.userId === params.userId && t.mealDate && t.mealDate >= params.from && t.mealDate <= params.to
    )
    .slice(0, limit)
    .map((t) => ({
      id: t.id,
      createdAt: t.createdAt,
      mealDate: t.mealDate,
      mealSlotId: t.mealSlotId,
      model: t.model,
      mode: t.mode,
      errorCode: t.errorCode,
      errorMessage: t.errorMessage,
      promptText: t.promptText,
      parsedItems: t.parsedItems,
      rawResponseSummary: t.rawResponseSummary?.slice(0, 4000),
    }));
}
