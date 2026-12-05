'use client';

import { useCallback, useState } from 'react';
import { Check, ChevronDown, ChevronUp, ExternalLink, Loader2, RefreshCw, X } from 'lucide-react';
import { AdminPager, AdminSearchBox } from './AdminListControls';
import { ADMIN_PAGE_SIZE, pageCount } from '@/lib/adminListShared';
import { REVIEW_REASONS, REVIEW_REASON_LABELS, classifyReviewFields, macroCalorieMismatch, type CatalogReviewEntry } from '@/lib/catalogReviewShared';

type Draft = { calories: string; protein: string; carbs: string; fat: string };
const FIELDS: Array<[keyof Draft, string]> = [
  ['calories', 'קלוריות'],
  ['protein', 'חלבון (ג׳)'],
  ['carbs', 'פחמימות (ג׳)'],
  ['fat', 'שומן (ג׳)'],
];

interface Props {
  onNotify: (msg: string, isError?: boolean) => void;
}

/**
 * Review queue for scraped products whose nutrition values were rejected (e.g. a label that merges two tables).
 * Nothing enters the catalog until an admin types per-100g values and approves. Loaded on demand only.
 */
export function AdminCatalogReviewCard({ onNotify }: Props) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [tableReady, setTableReady] = useState(true);
  const [items, setItems] = useState<CatalogReviewEntry[]>([]);
  const [pendingCount, setPendingCount] = useState<number | null>(null);
  const [reasonFilter, setReasonFilter] = useState<string>('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [total, setTotal] = useState(0);
  const [reasonCounts, setReasonCounts] = useState<Record<string, number>>({});
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async (reason: string = reasonFilter, pageNo: number = page, q: string = query) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ limit: String(ADMIN_PAGE_SIZE), offset: String(pageNo * ADMIN_PAGE_SIZE) });
      if (reason) params.set('reason', reason);
      if (q) params.set('q', q);
      const res = await fetch(`/api/admin/catalog-review?${params}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'טעינת תור הבדיקה נכשלה');
      const totalNow = Number(data.total) || 0;
      if (pageNo > 0 && (data.items || []).length === 0 && totalNow > 0) {
        // The last item of the last page was just handled: go back to the new last page.
        void load(reason, pageCount(totalNow) - 1, q);
        return;
      }
      setPage(pageNo);
      setTotal(totalNow);
      setTableReady(Boolean(data.tableReady));
      setItems(data.items || []);
      setPendingCount(data.pendingCount ?? 0);
      setReasonCounts(data.reasonCounts || {});
      setDrafts((prev) => {
        const next = { ...prev };
        for (const it of data.items as CatalogReviewEntry[]) {
          if (next[it.id]) continue;
          // Prefill only values that are plausible per 100 g; the reviewer must still confirm them.
          const e = it.extracted || {};
          const ok = (v: number | null | undefined, max: number) =>
            typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? String(v) : '';
          next[it.id] = {
            calories: ok(e.calories, 950),
            protein: ok(e.protein, 100),
            carbs: ok(e.carbs, 100),
            fat: ok(e.fat, 100),
          };
        }
        return next;
      });
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'טעינת תור הבדיקה נכשלה', true);
    } finally {
      setLoading(false);
    }
  }, [onNotify, reasonFilter, page, query]);

  const act = async (id: string, action: 'approve' | 'dismiss') => {
    setBusyId(id);
    try {
      const d = drafts[id];
      const res = await fetch('/api/admin/catalog-review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, id, ...(action === 'approve' ? { per100g: d } : {}) }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'הפעולה נכשלה');
      onNotify(
        action === 'approve'
          ? data.calorieMismatch
            ? 'המוצר אושר ונוסף לקטלוג (שים לב: הקלוריות לא תואמות לחלבון/פחמימות/שומן)'
            : 'המוצר אושר ונוסף לקטלוג'
          : 'המוצר נדחה'
      );
      void load(reasonFilter, page, query);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'הפעולה נכשלה', true);
    } finally {
      setBusyId(null);
    }
  };

  const numeric = (d?: Draft) =>
    d
      ? {
          calories: Number(d.calories),
          protein: Number(d.protein),
          carbs: Number(d.carbs),
          fat: Number(d.fat),
        }
      : null;

  return (
    <div className="pro-card" style={{ padding: 16, marginBottom: 12 }}>
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next && pendingCount === null) void load();
        }}
        style={{
          width: '100%',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          background: 'none',
          border: 'none',
          color: 'var(--text-primary)',
          cursor: 'pointer',
          fontWeight: 800,
          fontSize: 14,
          padding: 0,
        }}
      >
        <span>
          אישור מוצרים שנדחו (ערכים חסרים או לא אמינים)
          {pendingCount !== null && pendingCount > 0 ? ` — ${pendingCount} ממתינים` : ''}
        </span>
        {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
      </button>

      {open && (
        <div style={{ marginTop: 12, display: 'grid', gap: 12 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
            <button type="button" className="btn-surface" onClick={() => void load(reasonFilter, page, query)} disabled={loading} style={{ padding: '5px 10px', fontSize: 11.5, fontWeight: 700 }}>
              {loading ? <Loader2 size={12} className="spot-spinner" /> : <RefreshCw size={12} />} רענן
            </button>
            <span>מוצר נכנס לקטלוג רק אחרי שתזין ערכים ל-100 גרם ותאשר.</span>
          </div>

          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {[{ id: '', label: 'הכל', count: pendingCount ?? 0 }, ...REVIEW_REASONS.map((r) => ({ id: r as string, label: REVIEW_REASON_LABELS[r], count: reasonCounts[r] ?? 0 }))].map((t) => {
              const active = reasonFilter === t.id;
              return (
                <button
                  key={t.id || 'all'}
                  type="button"
                  className="btn-surface"
                  disabled={loading}
                  onClick={() => {
                    setReasonFilter(t.id);
                    void load(t.id, 0, query);
                  }}
                  style={{
                    padding: '4px 10px',
                    fontSize: 11.5,
                    fontWeight: active ? 800 : 600,
                    opacity: t.count === 0 && !active ? 0.5 : 1,
                    outline: active ? '2px solid var(--accent, #d4880f)' : 'none',
                  }}
                >
                  {t.label} ({t.count})
                </button>
              );
            })}
          </div>

          <AdminSearchBox
            applied={query}
            placeholder="חיפוש לפי שם, מותג או ברקוד"
            disabled={loading}
            onSearch={(term) => {
              setQuery(term);
              void load(reasonFilter, 0, term);
            }}
          />

          {!tableReady && (
            <div style={{ color: 'var(--warn-text)', fontSize: 12.5 }}>
              הטבלה catalog_review_queue עדיין לא קיימת — הרץ את המיגרציה 20261204_catalog_review_queue.sql.
            </div>
          )}
          {tableReady && !loading && items.length === 0 && (
            <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{query ? 'לא נמצאו מוצרים לחיפוש הזה.' : 'אין מוצרים ממתינים.'}</div>
          )}

          {items.map((it) => {
            const d = drafts[it.id];
            const n = numeric(d);
            const mismatch = n && Object.values(n).every(Number.isFinite) && macroCalorieMismatch(n);
            const busy = busyId === it.id;
            const issues = classifyReviewFields(it.extracted);
            const issueList = Object.values(issues);
            const hasMissing = issueList.some((x) => x.state === 'missing');
            const hasImplausible = issueList.some((x) => x.state === 'implausible');
            return (
              <div key={it.id} style={{ border: '1px solid var(--border-subtle)', borderRadius: 12, padding: 12, display: 'grid', gap: 8 }}>
                <div style={{ fontWeight: 800, fontSize: 13.5 }}>{it.name}</div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  {it.brand && <span>מותג: {it.brand}</span>}
                  {it.barcode && <span dir="ltr">ברקוד: {it.barcode}</span>}
                  <span>מקור: {it.sourceSiteId}</span>
                  <span style={{ color: 'var(--warn-text)' }}>{(REVIEW_REASON_LABELS as Record<string, string>)[it.reason] || it.reason}</span>
                  {hasMissing && <span style={{ color: 'var(--warn-text)', fontWeight: 800 }}>• יש ערך חסר</span>}
                  {hasImplausible && <span style={{ color: 'var(--danger-text, #c0392b)', fontWeight: 800 }}>• יש ערך לא אמין</span>}
                </div>
                {it.rawRows.length > 0 && (
                  <div style={{ fontSize: 11.5, display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                    {it.rawRows.map((r) => (
                      <span key={r.label}>
                        {r.label}: <strong>{r.valueText}</strong>
                      </span>
                    ))}
                  </div>
                )}
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
                  {FIELDS.map(([key, label]) => (
                    <label key={key} style={{ display: 'grid', gap: 2, fontSize: 11 }}>
                      <span>{label} ל-100 גרם</span>
                      <input
                        type="number"
                        inputMode="decimal"
                        min={0}
                        step="0.1"
                        value={d?.[key] ?? ''}
                        onChange={(e) => setDrafts((p) => ({ ...p, [it.id]: { ...p[it.id], [key]: e.target.value } }))}
                        style={{ width: 96, padding: '5px 8px', borderRadius: 8, border: '1px solid var(--border-subtle)', background: 'var(--card)', color: 'var(--text-primary)' }}
                      />
                      {issues[key].state === 'missing' && (
                        <span style={{ color: 'var(--warn-text)', fontWeight: 700 }}>חסר בדף</span>
                      )}
                      {issues[key].state === 'implausible' && (
                        <span style={{ color: 'var(--danger-text, #c0392b)', fontWeight: 700 }}>
                          בדף: {(issues[key] as { value: number }).value} — לא אמין
                        </span>
                      )}
                    </label>
                  ))}
                </div>
                {mismatch && (
                  <div style={{ fontSize: 11.5, color: 'var(--warn-text)' }}>
                    הקלוריות אינן תואמות לחלבון/פחמימות/שומן שהוזנו — בדוק מול האריזה.
                  </div>
                )}
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  {it.sourceUrl && (
                    <a href={it.sourceUrl} target="_blank" rel="noreferrer" className="btn-surface" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '5px 10px', fontSize: 11.5, fontWeight: 700, textDecoration: 'none', color: 'var(--text-primary)' }}>
                      <span>עמוד מקור</span>
                      <ExternalLink size={12} />
                    </a>
                  )}
                  <button type="button" className="btn-surface" disabled={busy} onClick={() => void act(it.id, 'approve')} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '5px 12px', fontSize: 11.5, fontWeight: 800, color: 'var(--ok-text)' }}>
                    {busy ? <Loader2 size={12} className="spot-spinner" /> : <Check size={12} />} אשר והוסף לקטלוג
                  </button>
                  <button type="button" className="btn-surface" disabled={busy} onClick={() => void act(it.id, 'dismiss')} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '5px 12px', fontSize: 11.5, fontWeight: 800 }}>
                    <X size={12} /> דחה
                  </button>
                </div>
              </div>
            );
          })}

          <AdminPager page={page} total={total} loading={loading} onPage={(n) => void load(reasonFilter, n, query)} />
        </div>
      )}
    </div>
  );
}
