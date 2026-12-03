'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Check, Loader2, Pencil, RefreshCw, ShieldBan } from 'lucide-react';

interface ReviewItem {
  id: string;
  barcode: string | null;
  queryKey: string | null;
  name: string;
  brand: string;
  category: string;
  per100g: { calories: number; protein: number; carbs: number; fat: number };
  units: Array<{ label: string; grams: number }>;
  sourceUrls: string[];
  note: string;
  reason: string;
  model: string;
  createdAt: string | null;
  /** False when the values are physically impossible per 100 g: approving as-is is not allowed, edit first. */
  acceptable: boolean;
}

interface Draft {
  name: string;
  brand: string;
  calories: string;
  protein: string;
  carbs: string;
  fat: string;
}

const card: React.CSSProperties = {
  padding: '12px 14px',
  borderRadius: 16,
  background: 'var(--surface-2)',
  border: '1px solid var(--border-subtle)',
};

const input: React.CSSProperties = {
  width: '100%',
  padding: '6px 8px',
  borderRadius: 10,
  border: '1px solid var(--border-subtle)',
  background: 'var(--surface-1, transparent)',
  color: 'inherit',
  fontFamily: 'inherit',
  fontSize: 13,
};

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url.slice(0, 40);
  }
}

/**
 * AI products whose values failed the plausibility checks. Users see them with an "invalid values" badge and
 * cannot add them; here an admin approves (values are right), edits and saves as trusted, or blocks.
 * Loads when the tab opens or on refresh only (no polling).
 */
export function AdminAiReviewSection() {
  const [items, setItems] = useState<ReviewItem[] | null>(null);
  const [setupRequired, setSetupRequired] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState('');
  const [editing, setEditing] = useState<Record<string, Draft>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/admin/ai-review', { cache: 'no-store' });
      const data = (await res.json().catch(() => null)) as { items?: ReviewItem[]; setupRequired?: boolean; error?: string } | null;
      if (!res.ok) throw new Error(data?.error || 'טעינה נכשלה');
      setItems(data?.items ?? []);
      setSetupRequired(Boolean(data?.setupRequired));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'טעינה נכשלה');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const decide = async (item: ReviewItem, action: 'approve' | 'edit' | 'block') => {
    if (action === 'block' && !window.confirm(`לחסום את "${item.name}"? המוצר יוסתר מכל המשתמשים.`)) return;
    setBusyId(item.id);
    setError('');
    try {
      const d = editing[item.id];
      const res = await fetch('/api/admin/ai-review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: item.id,
          action,
          ...(action === 'edit' && d
            ? {
                edit: {
                  name: d.name,
                  brand: d.brand,
                  per100g: { calories: d.calories, protein: d.protein, carbs: d.carbs, fat: d.fat },
                },
              }
            : {}),
        }),
      });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) throw new Error(data?.error || 'הפעולה נכשלה');
      setItems((prev) => (prev ?? []).filter((x) => x.id !== item.id));
      setEditing((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'הפעולה נכשלה');
    } finally {
      setBusyId('');
    }
  };

  const startEdit = (it: ReviewItem) =>
    setEditing((prev) => ({
      ...prev,
      [it.id]: {
        name: it.name,
        brand: it.brand,
        calories: String(it.per100g.calories),
        protein: String(it.per100g.protein),
        carbs: String(it.per100g.carbs),
        fat: String(it.per100g.fat),
      },
    }));

  const setField = (id: string, field: keyof Draft, value: string) =>
    setEditing((prev) => ({ ...prev, [id]: { ...prev[id], [field]: value } }));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <div>
          <h3 style={{ margin: 0, fontSize: 15, fontWeight: 800 }}>מוצרי AI לבדיקה {items ? `(${items.length})` : ''}</h3>
          <span style={{ fontSize: 12.5, color: 'var(--text-2)' }}>
            ערכים ש-AI מצא ולא עברו בדיקת תקינות. המשתמשים רואים אותם עם סימון &quot;ערכים לא תקינים&quot; ולא יכולים להוסיף
            אותם עד להחלטה שלך.
          </span>
        </div>
        <button type="button" className="btn-surface" onClick={() => void load()} disabled={loading} aria-label="רענון">
          {loading ? <Loader2 size={16} className="spin" /> : <RefreshCw size={16} />}
        </button>
      </div>

      {setupRequired && (
        <div role="alert" style={{ ...card, borderColor: 'var(--danger-text)', fontSize: 13 }}>
          חסרה מיגרציה: יש להריץ את supabase/migrations/20261203_ai_product_review.sql. עד אז מוצרים לבדיקה נשמרים רק
          בזיכרון השרת ולא יופיעו כאן באופן עקבי.
        </div>
      )}
      {error && (
        <div role="alert" style={{ ...card, color: 'var(--danger-text)', fontSize: 13 }}>
          {error}
        </div>
      )}
      {items && items.length === 0 && !loading && (
        <div style={{ ...card, fontSize: 13, color: 'var(--text-2)' }}>אין מוצרים שממתינים לבדיקה.</div>
      )}

      {(items ?? []).map((it) => {
        const d = editing[it.id];
        const busy = busyId === it.id;
        const m = it.per100g;
        return (
          <section key={it.id} style={{ ...card, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 14 }}>
                {it.name}
                {it.brand ? ` · ${it.brand}` : ''}
              </strong>
              <span className="num-mono" dir="ltr" style={{ fontSize: 12, color: 'var(--text-2)' }}>
                {it.barcode ? it.barcode : `"${it.queryKey ?? ''}"`}
              </span>
            </div>

            <div className="num-mono" dir="ltr" style={{ fontSize: 13, fontWeight: 700 }}>
              {m.calories} kcal · P {m.protein} · C {m.carbs} · F {m.fat}{' '}
              <span style={{ fontWeight: 500, color: 'var(--text-muted)' }}>/ 100 g</span>
            </div>

            <div style={{ fontSize: 12.5, color: 'var(--danger-text)', fontWeight: 700 }}>
              למה סומן: {it.reason || 'לא עבר בדיקת תקינות'}
            </div>
            {it.note && <div style={{ fontSize: 12.5, color: 'var(--text-2)' }}>הערת המודל: {it.note}</div>}
            <div style={{ fontSize: 12, color: 'var(--text-muted)', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {it.model && <span>מודל: {it.model}</span>}
              {it.createdAt && <span>{new Date(it.createdAt).toLocaleString('he-IL')}</span>}
              {it.units.length > 0 && <span>מידות: {it.units.map((u) => `${u.label}`).join(', ')}</span>}
            </div>
            {it.sourceUrls.length > 0 && (
              <div style={{ fontSize: 12, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                מקורות:
                {it.sourceUrls.map((u) => (
                  <a key={u} href={u} target="_blank" rel="noopener noreferrer" dir="ltr" style={{ color: '#60a5fa' }}>
                    {hostOf(u)}
                  </a>
                ))}
              </div>
            )}

            {d && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 8 }}>
                <label style={{ fontSize: 12 }}>
                  שם
                  <input style={input} value={d.name} onChange={(e) => setField(it.id, 'name', e.target.value)} />
                </label>
                <label style={{ fontSize: 12 }}>
                  מותג
                  <input style={input} value={d.brand} onChange={(e) => setField(it.id, 'brand', e.target.value)} />
                </label>
                {(
                  [
                    ['calories', 'קלוריות ל-100 גרם'],
                    ['protein', 'חלבון (גרם)'],
                    ['carbs', 'פחמימות (גרם)'],
                    ['fat', 'שומן (גרם)'],
                  ] as const
                ).map(([field, label]) => (
                  <label key={field} style={{ fontSize: 12 }}>
                    {label}
                    <input
                      style={input}
                      inputMode="decimal"
                      dir="ltr"
                      value={d[field]}
                      onChange={(e) => setField(it.id, field, e.target.value)}
                    />
                  </label>
                ))}
              </div>
            )}

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {!d ? (
                <>
                  <button
                    type="button"
                    className="btn-volt"
                    disabled={busy || !it.acceptable}
                    title={it.acceptable ? undefined : 'הערכים בלתי אפשריים ל-100 גרם, יש לערוך לפני אישור'}
                    onClick={() => void decide(it, 'approve')}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 14px', borderRadius: 999 }}
                  >
                    {busy ? <Loader2 size={15} className="spin" /> : <Check size={15} />} אשר כאמין
                  </button>
                  <button
                    type="button"
                    className="btn-surface"
                    disabled={busy}
                    onClick={() => startEdit(it)}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 14px', borderRadius: 999 }}
                  >
                    <Pencil size={15} /> ערוך
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn-volt"
                    disabled={busy}
                    onClick={() => void decide(it, 'edit')}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 14px', borderRadius: 999 }}
                  >
                    {busy ? <Loader2 size={15} className="spin" /> : <Check size={15} />} שמור כאמין
                  </button>
                  <button
                    type="button"
                    className="btn-surface"
                    disabled={busy}
                    onClick={() =>
                      setEditing((prev) => {
                        const next = { ...prev };
                        delete next[it.id];
                        return next;
                      })
                    }
                    style={{ padding: '7px 14px', borderRadius: 999 }}
                  >
                    ביטול עריכה
                  </button>
                </>
              )}
              <button
                type="button"
                className="btn-surface"
                disabled={busy}
                onClick={() => void decide(it, 'block')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '7px 14px',
                  borderRadius: 999,
                  color: 'var(--danger-text)',
                }}
              >
                <ShieldBan size={15} /> חסום
              </button>
            </div>
          </section>
        );
      })}
    </div>
  );
}
