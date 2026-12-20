'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Modal } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { Check, ChevronDown, ChevronUp, Loader2, RefreshCw, ShieldCheck, Undo2, X } from 'lucide-react';
import type { FoodCatalogItem, MacroTargets } from '@/types/nutrition';

/**
 * Super admin: review of catalog values ("SPOT verified").
 * - Trainee "fix values" copies: replace the catalog values (or a duplicate's), publish as a new product, dismiss.
 * - Source changes: a scraper sent new values for a row the admin had fixed: keep the fix or take the source.
 * - Log: every action, with undo.
 * This card is the in-app "inbox" for these items (the badge = pending count).
 */

interface Suggestion {
  id: string;
  catalogId: string;
  status: string;
  createdAt: string;
  problems?: string[];
  payload: {
    name: string;
    brand?: string;
    barcode?: string;
    per100g: MacroTargets;
    hasImage: boolean;
    ownerName?: string;
    ownerKind: 'trainee' | 'coach';
    fixedFrom?: { catalogId: string; name: string; brand?: string; sourceSiteName?: string; per100g: MacroTargets };
  };
}
interface SourceChange {
  catalogId: string;
  name?: string;
  brand?: string;
  sourceSiteName?: string;
  adminValues: MacroTargets;
  sourceBefore?: MacroTargets | null;
  sourceIncoming: MacroTargets;
  detectedAt: string;
}
interface LogEntry {
  id: number;
  catalogId: string;
  name?: string;
  action: 'lock' | 'publish' | 'keep_admin' | 'take_source' | 'auto_release' | 'undo';
  beforeValues?: MacroTargets | null;
  afterValues?: MacroTargets | null;
  actorName?: string | null;
  note?: string | null;
  createdAt: string;
  undoneAt?: string | null;
  builtIn?: boolean;
}
interface Counts {
  suggestions: number;
  sourceChanges: number;
  total: number;
}
interface Detail {
  suggestion: Suggestion;
  target: FoodCatalogItem | null;
  targetInDb: boolean;
  image: string | null;
  ownerStillHasFood: boolean;
  problems: string[];
  duplicates: Array<{ item: FoodCatalogItem; why: Array<'barcode' | 'name' | 'values'> }>;
  sameTarget: Array<{ id: string; ownerName?: string; per100g: MacroTargets }>;
}

const API = '/api/admin/catalog-verified';
const fmt = (m?: MacroTargets | null) =>
  m ? `${m.calories} קק״ל · ח ${m.protein} · פ ${m.carbs} · ש ${m.fat}` : '—';
const when = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleString('he-IL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
};
const ACTION_HE: Record<LogEntry['action'], string> = {
  lock: 'הוחלפו ערכים במאגר',
  publish: 'פורסם מוצר חדש',
  keep_admin: 'נשמר התיקון מול המקור',
  take_source: 'התקבלו ערכי המקור',
  auto_release: 'המקור התעדכן לערכי התיקון (שוחרר אוטומטית)',
  undo: 'ביטול פעולה',
};
const WHY_HE: Record<string, string> = { barcode: 'אותו ברקוד', name: 'שם דומה', values: 'ערכים קרובים' };

async function postJson(body: Record<string, unknown>) {
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.ok) throw new Error(data?.error || 'הפעולה נכשלה');
  return data as Record<string, unknown>;
}

const btn = (variant: 'primary' | 'ghost' | 'danger'): React.CSSProperties => ({
  border: variant === 'ghost' ? '1px solid var(--line)' : 0,
  background: variant === 'primary' ? 'var(--accent-volt)' : variant === 'danger' ? 'rgba(255,80,80,0.14)' : 'transparent',
  color: variant === 'primary' ? '#050608' : variant === 'danger' ? '#ff6b6b' : 'var(--text)',
  borderRadius: 12,
  padding: '8px 12px',
  fontSize: 13,
  fontWeight: 800,
  cursor: 'pointer',
  fontFamily: 'inherit',
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
});

function ValuesRow({ label, m, strong }: { label: string; m?: MacroTargets | null; strong?: boolean }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12.5 }}>
      <span style={{ color: 'var(--text-muted)' }}>{label}</span>
      <span className="num-mono" style={{ fontWeight: strong ? 800 : 500 }}>{fmt(m)}</span>
    </div>
  );
}

/** One suggestion: compare, pick the target / values, decide on the photo, then act. */
export function CatalogSuggestionReviewModal({
  suggestionId,
  onClose,
  onDone,
}: {
  suggestionId: string | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [targetId, setTargetId] = useState<string>('');
  const [valuesFrom, setValuesFrom] = useState<'fix' | 'target'>('fix');
  const [includeImage, setIncludeImage] = useState(false);

  useEffect(() => {
    if (!suggestionId) return;
    let cancelled = false;
    setDetail(null);
    setIncludeImage(false);
    setValuesFrom('fix');
    setLoading(true);
    fetch(`${API}?view=detail&id=${encodeURIComponent(suggestionId)}`, { cache: 'no-store' })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error || 'טעינת הפריט נכשלה');
        if (cancelled) return;
        setDetail(data as Detail);
        setTargetId((data as Detail).suggestion.catalogId || (data as Detail).duplicates[0]?.item.id || '');
      })
      .catch((e) => notifications.show({ color: 'red', message: e instanceof Error ? e.message : 'שגיאה' }))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [suggestionId]);

  const act = async (body: Record<string, unknown>, okMsg: string) => {
    setBusy(true);
    try {
      const data = await postJson({ id: suggestionId, ...body });
      notifications.show({ color: 'teal', message: okMsg });
      if (typeof data.warning === 'string') notifications.show({ color: 'yellow', message: data.warning });
      onDone();
      onClose();
    } catch (e) {
      notifications.show({ color: 'red', message: e instanceof Error ? e.message : 'הפעולה נכשלה' });
    } finally {
      setBusy(false);
    }
  };

  const s = detail?.suggestion;
  const targetOptions: Array<{ id: string; label: string; values: MacroTargets; note: string }> = [];
  if (detail?.target) {
    targetOptions.push({
      id: detail.target.id,
      label: detail.target.name,
      values: detail.target.per100g,
      note: `המוצר שהמתאמן תיקן${detail.target.sourceSiteName ? ` · ${detail.target.sourceSiteName}` : ''}`,
    });
  }
  for (const d of detail?.duplicates || []) {
    targetOptions.push({
      id: d.item.id,
      label: `${d.item.name}${d.item.brand ? ` · ${d.item.brand}` : ''}`,
      values: d.item.per100g,
      note: `${d.why.map((w) => WHY_HE[w]).join(', ')}${d.item.sourceSiteName ? ` · ${d.item.sourceSiteName}` : ''}`,
    });
  }
  const chosen = targetOptions.find((o) => o.id === targetId);
  const hasProblems = (detail?.problems || []).length > 0;

  return (
    <Modal
      opened={Boolean(suggestionId)}
      onClose={() => !busy && onClose()}
      title="בדיקת תיקון ערכים"
      centered
      size="lg"
      zIndex={400}
      styles={{ content: { borderRadius: 24, maxWidth: 'calc(100vw - 24px)' } }}
    >
      {loading || !s ? (
        <div style={{ display: 'flex', justifyContent: 'center', padding: 24 }}>
          <Loader2 className="spin" size={20} />
        </div>
      ) : (
        <div dir="rtl" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div>
            <div style={{ fontSize: 16, fontWeight: 800 }}>{s.payload.name}</div>
            <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
              {s.payload.ownerKind === 'coach' ? 'מאמן' : 'מתאמן'}: {s.payload.ownerName || '—'}
              {s.payload.barcode ? ` · ברקוד ${s.payload.barcode}` : ''} · {when(s.createdAt)}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
              המוצר האישי של {s.payload.ownerKind === 'coach' ? 'המאמן' : 'המתאמן'} לא משתנה בשום החלטה כאן.
              {!detail.ownerStillHasFood && ' (המוצר האישי כבר נמחק.)'}
            </div>
          </div>

          <div style={{ display: 'grid', gap: 4, padding: 12, borderRadius: 14, border: '1px solid var(--line)' }}>
            {s.payload.fixedFrom && <ValuesRow label="המקור כשתוקן" m={s.payload.fixedFrom.per100g} />}
            {detail.target && <ValuesRow label="במאגר עכשיו" m={detail.target.per100g} />}
            <ValuesRow label="התיקון" m={s.payload.per100g} strong />
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>כל הערכים ל-100 גרם</div>
          </div>

          {hasProblems && (
            <div style={{ fontSize: 12.5, color: '#ff6b6b', background: 'rgba(255,80,80,0.08)', padding: 10, borderRadius: 12 }}>
              ערכי התיקון לא עוברים בדיקות תקינות: {detail.problems.join(' · ')}. אפשר רק לאשר את ערכי המאגר או לדחות.
            </div>
          )}

          {detail.sameTarget.length > 0 && (
            <div style={{ fontSize: 12.5, padding: 10, borderRadius: 12, border: '1px dashed var(--line)' }}>
              עוד {detail.sameTarget.length} תיקונים לאותו מוצר:
              {detail.sameTarget.map((o) => (
                <div key={o.id} className="num-mono">
                  {o.ownerName || '—'}: {fmt(o.per100g)}
                </div>
              ))}
            </div>
          )}

          {s.payload.hasImage && (
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', padding: 10, borderRadius: 14, border: '1px solid var(--line)' }}>
              {detail.image ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={detail.image} alt="תמונת המוצר" style={{ width: 88, height: 88, objectFit: 'cover', borderRadius: 12 }} />
              ) : (
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>התמונה לא זמינה</div>
              )}
              <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={includeImage}
                  disabled={!detail.image}
                  onChange={(e) => setIncludeImage(e.currentTarget.checked)}
                />
                <span>
                  כלול את התמונה — היא תהיה גלויה לכל המשתמשים.
                  <br />
                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>ודא שאין בה פנים, שמות או פרטים אישיים.</span>
                </span>
              </label>
            </div>
          )}

          {targetOptions.length > 0 && (
            <div style={{ display: 'grid', gap: 6 }}>
              <div style={{ fontSize: 13, fontWeight: 800 }}>החלפה במאגר — באיזה מוצר?</div>
              {targetOptions.map((o) => (
                <label
                  key={o.id}
                  style={{
                    display: 'flex',
                    gap: 8,
                    alignItems: 'flex-start',
                    padding: 8,
                    borderRadius: 12,
                    border: `1px solid ${o.id === targetId ? 'var(--accent-soft)' : 'var(--line)'}`,
                    cursor: 'pointer',
                  }}
                >
                  <input type="radio" name="cv-target" checked={o.id === targetId} onChange={() => setTargetId(o.id)} />
                  <span style={{ display: 'grid', gap: 2, fontSize: 12.5 }}>
                    <span style={{ fontWeight: 700 }}>{o.label}</span>
                    <span className="num-mono">{fmt(o.values)}</span>
                    <span style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>{o.note}</span>
                  </span>
                </label>
              ))}
              {chosen && (
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 13 }}>
                  <label style={{ display: 'inline-flex', gap: 6, cursor: 'pointer' }}>
                    <input
                      type="radio"
                      name="cv-values"
                      checked={valuesFrom === 'fix'}
                      disabled={hasProblems}
                      onChange={() => setValuesFrom('fix')}
                    />
                    ערכי התיקון
                  </label>
                  <label style={{ display: 'inline-flex', gap: 6, cursor: 'pointer' }}>
                    <input type="radio" name="cv-values" checked={valuesFrom === 'target'} onChange={() => setValuesFrom('target')} />
                    ערכי המוצר שבמאגר (המאגר צדק — אשר אותם)
                  </label>
                </div>
              )}
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                הערכים יינעלו: הסקרייפרים לא ידרסו אותם. אם המקור ישתנה בעתיד — זה יופיע כאן לאישור. אפשר לבטל ביומן.
              </div>
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-start' }}>
            <button
              type="button"
              style={btn('primary')}
              disabled={busy || !chosen || (valuesFrom === 'fix' && hasProblems)}
              onClick={() =>
                act(
                  { action: 'apply', mode: 'replace', targetId, valuesFrom: hasProblems ? 'target' : valuesFrom, includeImage },
                  'הערכים במאגר עודכנו לכל המשתמשים'
                )
              }
            >
              {busy ? <Loader2 size={14} className="spin" /> : <Check size={14} />} החלף ערכים במאגר
            </button>
            <button
              type="button"
              style={btn('ghost')}
              disabled={busy || hasProblems}
              onClick={() => act({ action: 'apply', mode: 'publish', includeImage }, 'פורסם כמוצר חדש לכל המשתמשים')}
            >
              <ShieldCheck size={14} /> פרסם כמוצר חדש לכולם
            </button>
            <button type="button" style={btn('danger')} disabled={busy} onClick={() => act({ action: 'dismiss' }, 'התיקון נדחה')}>
              <X size={14} /> דחה
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

export function AdminCatalogVerifiedCard() {
  const [counts, setCounts] = useState<Counts | null>(null);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'suggestions' | 'source' | 'log'>('suggestions');
  const [loading, setLoading] = useState(false);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [sourceChanges, setSourceChanges] = useState<SourceChange[]>([]);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [reviewId, setReviewId] = useState<string | null>(null);

  const loadCounts = useCallback(() => {
    fetch(`${API}?view=counts`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d?.counts && setCounts(d.counts as Counts))
      .catch(() => undefined);
  }, []);

  const loadQueue = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`${API}?view=queue`, { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || 'הטעינה נכשלה');
      setCounts(data.counts);
      setSuggestions(data.suggestions || []);
      setSourceChanges(data.sourceChanges || []);
      setLog(data.log || []);
    } catch (e) {
      notifications.show({ color: 'red', message: e instanceof Error ? e.message : 'הטעינה נכשלה' });
    } finally {
      setLoading(false);
    }
  }, []);

  // Counts only on mount (one tiny request); the lists load when the card is opened.
  useEffect(() => {
    loadCounts();
  }, [loadCounts]);
  useEffect(() => {
    if (open) void loadQueue();
  }, [open, loadQueue]);

  const run = async (key: string, body: Record<string, unknown>, okMsg: string) => {
    setBusyKey(key);
    try {
      const data = await postJson(body);
      const extra =
        typeof data.moved === 'number'
          ? ` (${data.moved} הועברו${Array.isArray(data.failed) && data.failed.length ? `, ${data.failed.length} נכשלו` : ''})`
          : '';
      notifications.show({ color: 'teal', message: okMsg + extra });
      await loadQueue();
    } catch (e) {
      notifications.show({ color: 'red', message: e instanceof Error ? e.message : 'הפעולה נכשלה' });
    } finally {
      setBusyKey(null);
    }
  };

  const total = counts?.total ?? 0;

  return (
    <section
      aria-label="אישורי מאגר המזון"
      className="pro-card"
      style={{
        padding: '14px 16px',
        borderRadius: 24,
        border: total > 0 ? '1.5px solid var(--accent-soft)' : '1px solid var(--line)',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          style={{ border: 0, background: 'transparent', padding: 0, display: 'inline-flex', alignItems: 'center', gap: 8, color: 'var(--text)', cursor: 'pointer', fontFamily: 'inherit' }}
        >
          <ShieldCheck size={17} color={total > 0 ? 'var(--accent-volt)' : 'currentColor'} />
          <span style={{ fontSize: 15.5, fontWeight: 800 }}>אישורי מאגר המזון</span>
          {total > 0 && (
            <span className="num-mono" style={{ padding: '2px 8px', borderRadius: 999, fontSize: 11.5, fontWeight: 800, background: 'var(--accent-volt)', color: '#050608' }}>
              {total} ממתינים
            </span>
          )}
          {open ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
        </button>
        {open && (
          <button type="button" style={btn('ghost')} onClick={() => void loadQueue()} disabled={loading} aria-label="רענן">
            {loading ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
          </button>
        )}
      </div>

      {open && (
        <>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {(
              [
                ['suggestions', `תיקוני מתאמנים (${counts?.suggestions ?? 0})`],
                ['source', `שינויי מקור (${counts?.sourceChanges ?? 0})`],
                ['log', 'יומן פעולות'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setTab(k)}
                style={{ ...btn('ghost'), background: tab === k ? 'var(--surface-2, rgba(255,255,255,0.06))' : 'transparent', padding: '6px 10px', fontSize: 12.5 }}
              >
                {label}
              </button>
            ))}
          </div>

          {tab === 'suggestions' && (
            <div style={{ display: 'grid', gap: 8 }}>
              {suggestions.length === 0 && <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>אין תיקונים ממתינים.</div>}
              {suggestions.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setReviewId(s.id)}
                  style={{ textAlign: 'right', border: '1px solid var(--line)', borderRadius: 14, padding: 10, background: 'transparent', color: 'var(--text)', cursor: 'pointer', fontFamily: 'inherit', display: 'grid', gap: 3 }}
                >
                  <span style={{ fontWeight: 800, fontSize: 13.5 }}>
                    {s.payload.name}
                    {s.payload.hasImage ? ' 📷' : ''}
                  </span>
                  <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    {s.payload.ownerName || '—'} · {when(s.createdAt)}
                  </span>
                  {s.payload.fixedFrom && (
                    <span className="num-mono" style={{ fontSize: 12 }}>
                      {fmt(s.payload.fixedFrom.per100g)} ← {fmt(s.payload.per100g)}
                    </span>
                  )}
                  {(s.problems || []).length > 0 && <span style={{ fontSize: 11.5, color: '#ff6b6b' }}>ערכים לא תקינים</span>}
                </button>
              ))}
            </div>
          )}

          {tab === 'source' && (
            <div style={{ display: 'grid', gap: 8 }}>
              {sourceChanges.length === 0 && (
                <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>אין מוצרים שהמקור שלהם השתנה מאז שתיקנת.</div>
              )}
              {sourceChanges.map((c) => (
                <div key={c.catalogId} style={{ border: '1px solid var(--line)', borderRadius: 14, padding: 10, display: 'grid', gap: 4 }}>
                  <div style={{ fontWeight: 800, fontSize: 13.5 }}>
                    {c.name || c.catalogId}
                    {c.sourceSiteName ? <span style={{ fontWeight: 500, color: 'var(--text-muted)' }}> · {c.sourceSiteName}</span> : null}
                  </div>
                  <ValuesRow label="המקור כשתיקנת" m={c.sourceBefore} />
                  <ValuesRow label="התיקון שלך (מוצג עכשיו)" m={c.adminValues} strong />
                  <ValuesRow label="המקור עכשיו" m={c.sourceIncoming} />
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                    <button
                      type="button"
                      style={btn('ghost')}
                      disabled={busyKey !== null}
                      onClick={() => run(`keep-${c.catalogId}`, { action: 'resolve-source', catalogId: c.catalogId, choice: 'keep_admin' }, 'התיקון נשמר')}
                    >
                      השאר את התיקון
                    </button>
                    <button
                      type="button"
                      style={btn('primary')}
                      disabled={busyKey !== null}
                      onClick={() => run(`take-${c.catalogId}`, { action: 'resolve-source', catalogId: c.catalogId, choice: 'take_source' }, 'ערכי המקור התקבלו')}
                    >
                      קבל את ערכי המקור
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {tab === 'log' && (
            <div style={{ display: 'grid', gap: 8 }}>
              {log.length === 0 && <div style={{ fontSize: 13, color: 'var(--text-muted)' }}>עוד לא בוצעו פעולות.</div>}
              {log.map((e) => {
                const undoable = !e.undoneAt && ['lock', 'publish', 'keep_admin', 'take_source'].includes(e.action);
                return (
                  <div key={e.id} style={{ border: '1px solid var(--line)', borderRadius: 14, padding: 10, display: 'grid', gap: 3, opacity: e.undoneAt ? 0.55 : 1 }}>
                    <div style={{ fontSize: 13, fontWeight: 800 }}>
                      {e.action === 'publish' && e.builtIn ? 'הוחלפו ערכים במוצר מובנה' : ACTION_HE[e.action]} ·{' '}
                      {e.name || e.catalogId}
                    </div>
                    {(e.beforeValues || e.afterValues) && e.action !== 'undo' && (
                      <div className="num-mono" style={{ fontSize: 12 }}>
                        {e.beforeValues ? `${fmt(e.beforeValues)} ← ` : ''}
                        {fmt(e.afterValues)}
                      </div>
                    )}
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      {e.actorName || 'מערכת'} · {when(e.createdAt)}
                      {e.note ? ` · ${e.note}` : ''}
                      {e.undoneAt ? ` · בוטל ${when(e.undoneAt)}` : ''}
                    </div>
                    {undoable && (
                      <div>
                        <button
                          type="button"
                          style={{ ...btn('ghost'), padding: '5px 10px', fontSize: 12 }}
                          disabled={busyKey !== null}
                          onClick={() => run(`undo-${e.id}`, { action: 'undo', logId: e.id }, 'הפעולה בוטלה')}
                        >
                          <Undo2 size={13} /> בטל
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
              <div style={{ borderTop: '1px solid var(--line)', paddingTop: 10, display: 'grid', gap: 6 }}>
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  מוצרי מערכת גלובליים (הישנים) נשלחים לכל מתאמן בכל סנכרון ומוגבלים ל-300. העברה למאגר מבטלת את המגבלה ואת התעבורה.
                  אחרי ההעברה הם יופיעו בחיפוש כמוצרים מאומתים ולא ברשימת המוצרים האישיים.
                </div>
                <div>
                  <button
                    type="button"
                    style={btn('ghost')}
                    disabled={busyKey !== null}
                    onClick={() => {
                      if (window.confirm('להעביר את כל מוצרי המערכת הגלובליים למאגר כמוצרים מאומתים?')) {
                        void run('migrate', { action: 'migrate-globals' }, 'ההעברה הסתיימה');
                      }
                    }}
                  >
                    העבר מוצרים גלובליים למאגר
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      <CatalogSuggestionReviewModal suggestionId={reviewId} onClose={() => setReviewId(null)} onDone={() => void loadQueue()} />
    </section>
  );
}
