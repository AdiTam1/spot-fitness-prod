'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Loader2, RefreshCw, ShieldBan, Undo2 } from 'lucide-react';

interface Row {
  catalogId: string;
  catalogName: string;
  count: number;
  lastModelKcal: number;
  catalogKcal: number;
  blocked: boolean;
}
interface Block {
  catalogId: string;
  name: string;
  reason: string;
  blockedAt: string | null;
}
interface Payload {
  rows: Row[];
  blocks: Block[];
  setupRequired?: boolean;
  tracesSetupRequired?: boolean;
  totals?: { items: number; replacedByCatalog: number; needsReview: number };
}

const card: React.CSSProperties = {
  padding: '12px 14px',
  borderRadius: 16,
  background: 'var(--surface-2)',
  border: '1px solid var(--border-subtle)',
};

/**
 * Catalog rows that the AI grounding refused (the catalog disagreed with the model and no independent source
 * confirmed it) or that drifted most in recent traces. An admin can block a row from AI grounding / prompt
 * references (the row stays in the catalog and in search). Loads on open / refresh only (no polling).
 */
export function AdminGroundingReviewSection() {
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/admin/ai-grounding-review', { cache: 'no-store' });
      const json = (await res.json().catch(() => null)) as (Payload & { error?: string }) | null;
      if (!res.ok || !json) throw new Error(json?.error || 'טעינה נכשלה');
      setData(json);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'טעינה נכשלה');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const act = async (catalogId: string, action: 'block' | 'unblock', name = '') => {
    if (action === 'block' && !window.confirm(`לחסום את "${name || catalogId}" מ-AI? השורה תישאר בקטלוג ובחיפוש.`)) return;
    setBusyId(catalogId);
    setError('');
    try {
      const res = await fetch('/api/admin/ai-grounding-review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ catalogId, action, name, reason: 'נחסם ע״י מנהל מסך בדיקת AI' }),
      });
      const json = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) throw new Error(json?.error || 'הפעולה נכשלה');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'הפעולה נכשלה');
    } finally {
      setBusyId('');
    }
  };

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
          שורות קטלוג שה-AI דחה או שסטו מהמודל ב-250 הניתוחים האחרונים
          {data?.totals ? ` · ${data.totals.needsReview} דחיות מתוך ${data.totals.items} פריטים` : ''}
        </div>
        <button type="button" className="btn-surface" onClick={() => void load()} disabled={loading} style={{ padding: '6px 12px', borderRadius: 999 }}>
          {loading ? <Loader2 size={15} className="spin" /> : <RefreshCw size={15} />}
        </button>
      </div>

      {error && <div style={{ ...card, color: 'var(--danger-text)' }}>{error}</div>}
      {data?.setupRequired && (
        <div style={card}>
          כדי לחסום שורות יש להריץ את migration ‏<span dir="ltr">20261204_grounding_row_blocks.sql</span>. הרשימה למטה עדיין מוצגת.
        </div>
      )}
      {data?.tracesSetupRequired && <div style={card}>טבלת ה-traces עדיין לא קיימת — אין נתונים להצגה.</div>}

      {!loading && data && data.rows.length === 0 && !error && <div style={card}>אין שורות שנדחו בניתוחים האחרונים.</div>}

      {data?.rows.map((r) => (
        <section key={r.catalogId} style={{ ...card, display: 'grid', gap: 6, opacity: r.blocked ? 0.6 : 1 }}>
          <div style={{ fontWeight: 700 }}>{r.catalogName || r.catalogId}</div>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }} dir="ltr">
            {r.catalogId}
          </div>
          <div style={{ fontSize: 13 }}>
            קטלוג: {Math.round(r.catalogKcal)} קק״ל/100g · מודל: {Math.round(r.lastModelKcal)} קק״ל/100g · {r.count} פעמים
          </div>
          <div>
            {r.blocked ? (
              <span style={{ fontSize: 12 }}>חסומה</span>
            ) : (
              <button
                type="button"
                className="btn-surface"
                disabled={busyId === r.catalogId}
                onClick={() => void act(r.catalogId, 'block', r.catalogName)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 14px', borderRadius: 999, color: 'var(--danger-text)' }}
              >
                {busyId === r.catalogId ? <Loader2 size={15} className="spin" /> : <ShieldBan size={15} />} חסום מ-AI
              </button>
            )}
          </div>
        </section>
      ))}

      {data && data.blocks.length > 0 && (
        <>
          <div style={{ fontWeight: 700, marginTop: 6 }}>שורות חסומות ({data.blocks.length})</div>
          {data.blocks.map((b) => (
            <section key={b.catalogId} style={{ ...card, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <div>
                <div>{b.name || b.catalogId}</div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)' }} dir="ltr">
                  {b.catalogId}
                </div>
              </div>
              <button
                type="button"
                className="btn-surface"
                disabled={busyId === b.catalogId}
                onClick={() => void act(b.catalogId, 'unblock')}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 14px', borderRadius: 999 }}
              >
                {busyId === b.catalogId ? <Loader2 size={15} className="spin" /> : <Undo2 size={15} />} בטל חסימה
              </button>
            </section>
          ))}
        </>
      )}
    </div>
  );
}
