'use client';

import { useCallback, useState } from 'react';
import { Check, ChevronDown, ChevronUp, ExternalLink, Loader2, RefreshCw, Undo2 } from 'lucide-react';
import {
  MERGE_STATUSES,
  MERGE_STATUS_LABELS,
  type CatalogMergeSummary,
  type MergeSide,
  type MergeStatus,
} from '@/lib/catalogMergeShared';

interface Props {
  onNotify: (msg: string, isError?: boolean) => void;
}

const macros = (s: MergeSide) => `${s.calories} קל׳ · ח ${s.protein} · פ ${s.carbs} · ש ${s.fat}`;

function Side({ title, s, barcode }: { title: string; s: MergeSide; barcode?: string }) {
  return (
    <div style={{ display: 'grid', gap: 2, fontSize: 12, minWidth: 0 }}>
      <div style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 700 }}>{title}</div>
      <div style={{ fontWeight: 800 }}>{s.name}</div>
      {s.brand && <div>מותג: {s.brand}</div>}
      {barcode && <div dir="ltr" style={{ textAlign: 'right' }}>ברקוד: {barcode}</div>}
      <div>{macros(s)} <span style={{ color: 'var(--text-muted)' }}>(ל-100 גרם)</span></div>
      {s.sourceUrl && (
        <a href={s.sourceUrl} target="_blank" rel="noreferrer" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, color: 'var(--text-primary)' }}>
          עמוד מקור <ExternalLink size={11} />
        </a>
      )}
    </div>
  );
}

/**
 * Foodiepedia merges: a price-page product (has a barcode) folded into the matching /product/ row instead of being
 * inserted as a second row. Review each one; undo restores both rows and the importer never merges that pair again.
 */
export function AdminCatalogMergesCard({ onNotify }: Props) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [tableReady, setTableReady] = useState(true);
  const [status, setStatus] = useState<MergeStatus>('applied');
  const [items, setItems] = useState<CatalogMergeSummary[]>([]);
  const [counts, setCounts] = useState<Record<MergeStatus, number> | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(
    async (s: MergeStatus) => {
      setLoading(true);
      try {
        const res = await fetch(`/api/admin/catalog-merges?limit=10&status=${s}`, { cache: 'no-store' });
        const data = await res.json();
        if (!res.ok) throw new Error(data?.error || 'טעינת האיחודים נכשלה');
        setTableReady(Boolean(data.tableReady));
        setItems(data.items || []);
        setCounts(data.counts || null);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : 'טעינת האיחודים נכשלה', true);
      } finally {
        setLoading(false);
      }
    },
    [onNotify]
  );

  const act = async (id: string, action: 'confirm' | 'undo') => {
    if (action === 'undo' && !window.confirm('לבטל את האיחוד? המוצר ממדף המחירים ייכנס שוב כשורה נפרדת, והברקוד יוסר מהמוצר השני.')) return;
    setBusyId(id);
    try {
      const res = await fetch('/api/admin/catalog-merges', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, id }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error || 'הפעולה נכשלה');
      onNotify(action === 'confirm' ? 'האיחוד אושר' : 'האיחוד בוטל והמוצרים הוחזרו כשורות נפרדות');
      void load(status);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'הפעולה נכשלה', true);
    } finally {
      setBusyId(null);
    }
  };

  const pending = counts?.applied;

  return (
    <div className="pro-card" style={{ padding: 16, marginBottom: 12 }}>
      <button
        type="button"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next && counts === null) void load(status);
        }}
        style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'none', border: 'none', color: 'var(--text-primary)', cursor: 'pointer', fontWeight: 800, fontSize: 14, padding: 0 }}
      >
        <span>
          איחודי מוצרים כפולים (פודיפדיה)
          {pending ? ` — ${pending} ממתינים לבדיקה` : ''}
        </span>
        {open ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
      </button>

      {open && (
        <div style={{ marginTop: 12, display: 'grid', gap: 12 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, color: 'var(--text-muted)', flexWrap: 'wrap' }}>
            <button type="button" className="btn-surface" onClick={() => void load(status)} disabled={loading} style={{ padding: '5px 10px', fontSize: 11.5, fontWeight: 700 }}>
              {loading ? <Loader2 size={12} className="spot-spinner" /> : <RefreshCw size={12} />} רענן
            </button>
            <span>מוצר מדף מחירים שזוהה כזהה למוצר קיים אוחד אליו (נוסף ברקוד) במקום ליצור שורה כפולה. אפשר לאשר או לבטל.</span>
          </div>

          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {MERGE_STATUSES.map((s) => (
              <button
                key={s}
                type="button"
                className="btn-surface"
                disabled={loading}
                onClick={() => {
                  setStatus(s);
                  void load(s);
                }}
                style={{ padding: '4px 10px', fontSize: 11.5, fontWeight: status === s ? 800 : 600, outline: status === s ? '2px solid var(--accent, #d4880f)' : 'none' }}
              >
                {MERGE_STATUS_LABELS[s]} ({counts?.[s] ?? 0})
              </button>
            ))}
          </div>

          {!tableReady && (
            <div style={{ color: 'var(--warn-text)', fontSize: 12.5 }}>
              הטבלה catalog_merge_log עדיין לא קיימת — הרץ את המיגרציה 20261206_catalog_merge_log.sql. עד אז הייבוא לא מאחד מוצרים.
            </div>
          )}
          {tableReady && !loading && items.length === 0 && (
            <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>אין איחודים בקטגוריה הזאת.</div>
          )}

          {items.map((it) => {
            const busy = busyId === it.id;
            return (
              <div key={it.id} style={{ border: '1px solid var(--border-subtle)', borderRadius: 12, padding: 12, display: 'grid', gap: 10 }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
                  <Side title="נשאר (מוצר ערכים תזונתיים, קיבל ברקוד)" s={it.kept} barcode={it.barcode} />
                  <Side title="אוחד אליו (מדף מחירים, לא נוצרה לו שורה)" s={it.dropped} />
                </div>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {it.status === 'applied' && (
                    <button type="button" className="btn-surface" disabled={busy} onClick={() => void act(it.id, 'confirm')} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '5px 12px', fontSize: 11.5, fontWeight: 800, color: 'var(--ok-text)' }}>
                      {busy ? <Loader2 size={12} className="spot-spinner" /> : <Check size={12} />} האיחוד נכון
                    </button>
                  )}
                  {it.status !== 'undone' && (
                    <button type="button" className="btn-surface" disabled={busy} onClick={() => void act(it.id, 'undo')} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '5px 12px', fontSize: 11.5, fontWeight: 800 }}>
                      <Undo2 size={12} /> בטל איחוד
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
