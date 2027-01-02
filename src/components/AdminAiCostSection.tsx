'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import type { AiUsageCostLine, AiUsageRecentEvent, AiUsageSummary } from '@/lib/aiUsageLog';

interface Props {
  /** Window in hours, same value as the monitoring panel's range selector. */
  hours: string;
  windowLabel: string;
  resolveActorName: (id?: string | null) => string;
}

const MODULE_LABELS: Record<string, string> = {
  analyze_meal: 'פענוח ארוחה (טקסט/תמונה/קול)',
  recommend_meal: 'המלצת ארוחה',
  recommend_learn_rule: 'לימוד העדפות מתאמן',
  food_density: 'משקל למ"ל של מאכל (כלי הגשה)',
  semantic_rewrite: 'שכתוב חיפוש סמנטי',
  embed_query: 'Embedding לשאילתת חיפוש',
  embed_catalog: 'Embedding לקטלוג (אינדוקס)',
  ai_lookup_barcode: 'זיהוי מוצר לפי ברקוד (רשת)',
  ai_lookup_text: 'זיהוי מוצר לפי טקסט (רשת)',
};
const ROLE_LABELS: Record<string, string> = { trainee: 'מתאמן', coach: 'מאמן', admin: 'מנהל', system: 'מערכת' };

const nf = new Intl.NumberFormat('he-IL');
const usd = (n: number) => (n > 0 && n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`);
const tok = (n: number) =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 10_000 ? `${(n / 1000).toFixed(1)}K` : nf.format(n);

const card: React.CSSProperties = {
  padding: '12px 14px',
  borderRadius: 16,
  background: 'var(--surface-2)',
  border: '1px solid var(--border-subtle)',
};

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div style={{ ...card, display: 'flex', flexDirection: 'column', gap: 2 }}>
      <span style={{ fontSize: 12, color: 'var(--text-2)' }}>{label}</span>
      <span className="num-mono" style={{ fontSize: 20, fontWeight: 800 }} dir="ltr">
        {value}
      </span>
      {hint && <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{hint}</span>}
    </div>
  );
}

function Table({
  title,
  lines,
  label,
  showBar,
  sub,
}: {
  title: string;
  lines: AiUsageCostLine[];
  label: (l: AiUsageCostLine) => string;
  showBar?: boolean;
  sub?: (l: AiUsageCostLine) => string | undefined;
}) {
  const max = Math.max(0.0001, ...lines.map((l) => l.costUsd));
  return (
    <section style={card}>
      <h3 style={{ margin: '0 0 8px', fontSize: 14, fontWeight: 800 }}>{title}</h3>
      {lines.length === 0 ? (
        <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>אין נתונים בטווח הזה.</span>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12.5 }}>
            <thead>
              <tr style={{ color: 'var(--text-2)', textAlign: 'right' }}>
                <th style={{ padding: '4px 6px', fontWeight: 700 }}>שם</th>
                <th style={{ padding: '4px 6px', fontWeight: 700 }}>קריאות</th>
                <th style={{ padding: '4px 6px', fontWeight: 700 }}>כשלים</th>
                <th style={{ padding: '4px 6px', fontWeight: 700 }}>קלט</th>
                <th style={{ padding: '4px 6px', fontWeight: 700 }}>פלט+חשיבה</th>
                <th style={{ padding: '4px 6px', fontWeight: 700 }}>חיפושים</th>
                <th style={{ padding: '4px 6px', fontWeight: 700 }}>זמן ממוצע</th>
                <th style={{ padding: '4px 6px', fontWeight: 700 }}>עלות משוערת</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l) => (
                <tr key={l.key} style={{ borderTop: '1px solid var(--border-subtle)' }}>
                  <td style={{ padding: '6px', fontWeight: 600 }}>
                    {label(l)}
                    {sub?.(l) && <div style={{ fontSize: 11, color: 'var(--text-muted)', fontWeight: 500 }}>{sub(l)}</div>}
                  </td>
                  <td className="num-mono" style={{ padding: '6px' }}>{nf.format(l.calls)}</td>
                  <td className="num-mono" style={{ padding: '6px', color: l.failedCalls ? 'var(--danger-text)' : undefined }}>
                    {nf.format(l.failedCalls)}
                  </td>
                  <td className="num-mono" style={{ padding: '6px' }}>{tok(l.inputTokens + l.toolTokens)}</td>
                  <td className="num-mono" style={{ padding: '6px' }}>{tok(l.outputTokens + l.thinkingTokens)}</td>
                  <td className="num-mono" style={{ padding: '6px' }}>{nf.format(l.searchQueries)}</td>
                  <td className="num-mono" style={{ padding: '6px' }}>{l.avgMs ? `${(l.avgMs / 1000).toFixed(1)}s` : '—'}</td>
                  <td className="num-mono" style={{ padding: '6px', fontWeight: 700, minWidth: 90 }} dir="ltr">
                    {usd(l.costUsd)}
                    {showBar && (
                      <div
                        style={{
                          height: 4,
                          marginTop: 3,
                          borderRadius: 2,
                          background: 'var(--accent)',
                          width: `${Math.max(3, Math.round((l.costUsd / max) * 100))}%`,
                        }}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function AdminAiCostSection({ hours, windowLabel, resolveActorName }: Props) {
  const [summary, setSummary] = useState<AiUsageSummary | null>(null);
  const [recent, setRecent] = useState<AiUsageRecentEvent[]>([]);
  const [moduleFilter, setModuleFilter] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [setupRequired, setSetupRequired] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ hours, recent: '30' });
      if (moduleFilter) qs.set('module', moduleFilter);
      const res = await fetch(`/api/admin/ai-usage?${qs.toString()}`, { cache: 'no-store' });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.summary) {
        setError(data?.error || 'טעינת נתוני העלות נכשלה');
        return;
      }
      setSummary(data.summary as AiUsageSummary);
      setRecent(Array.isArray(data.recent) ? (data.recent as AiUsageRecentEvent[]) : []);
      setSetupRequired(Boolean(data.setupRequired));
    } catch {
      setError('שגיאת תקשורת בטעינת נתוני העלות');
    } finally {
      setLoading(false);
    }
  }, [hours, moduleFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  const t = summary?.totals;
  const perCall = t && t.calls > 0 ? t.costUsd / t.calls : 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 13, color: 'var(--text-2)' }}>
          כל קריאה למודל AI באפליקציה, ב{windowLabel} האחרונים. העלות היא <b>הערכה לפני הקצאות חינמיות</b>.
        </span>
        <button
          type="button"
          onClick={() => void load()}
          disabled={loading}
          className="btn-surface"
          style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '5px 12px', fontSize: 12.5, cursor: 'pointer' }}
        >
          {loading ? <Loader2 size={13} className="spot-spinner" /> : <RefreshCw size={13} />}
          רענן
        </button>
      </div>

      {error && (
        <div role="alert" style={{ ...card, color: 'var(--danger-text)', fontSize: 13 }}>
          {error}
        </div>
      )}

      {setupRequired && (
        <div style={{ ...card, fontSize: 13 }}>
          טבלת הרישום טרם נוצרה ב-Supabase. יש להריץ פעם אחת את הקובץ{' '}
          <code dir="ltr">supabase/migrations/20261201_ai_usage_events.sql</code> ב-SQL Editor. עד אז הנתונים נשמרים רק בזיכרון השרת.
        </div>
      )}

      {summary && t && (
        <>
          {summary.source === 'memory' && !setupRequired && (
            <div style={{ ...card, fontSize: 12.5, color: 'var(--text-2)' }}>
              מוצג מזיכרון השרת (אין חיבור Supabase עם service role): הנתונים אובדים באיתחול.
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 }}>
            <Kpi label="עלות משוערת" value={usd(t.costUsd)} hint={perCall ? `ממוצע ${usd(perCall)} לקריאה` : undefined} />
            <Kpi label="קריאות ל-AI" value={nf.format(t.calls)} hint={t.failedCalls ? `${nf.format(t.failedCalls)} נכשלו` : 'ללא כשלים'} />
            <Kpi label="טוקני קלט" value={tok(t.inputTokens + t.toolTokens)} hint={t.toolTokens ? `מתוכם ${tok(t.toolTokens)} תוצאות חיפוש` : undefined} />
            <Kpi label="טוקני פלט + חשיבה" value={tok(t.outputTokens + t.thinkingTokens)} hint={t.thinkingTokens ? `מתוכם ${tok(t.thinkingTokens)} חשיבה` : undefined} />
            <Kpi label="שאילתות חיפוש ברשת" value={nf.format(t.searchQueries)} />
          </div>
          {(t.assumedPriceCalls > 0 || t.estimatedTokenCalls > 0) && (
            <div style={{ ...card, fontSize: 12, color: 'var(--text-2)' }}>
              {t.assumedPriceCalls > 0 && (
                <div>
                  ל-{nf.format(t.assumedPriceCalls)} קריאות אין מחיר מאומת למודל, והשתמשנו בהנחה. אפשר לעדכן ב-<code dir="ltr">src/lib/aiPricing.ts</code> או במשתנה
                  הסביבה <code dir="ltr">AI_PRICING_JSON</code>.
                </div>
              )}
              {t.estimatedTokenCalls > 0 && (
                <div>ב-{nf.format(t.estimatedTokenCalls)} קריאות (embeddings) מספר הטוקנים הוא הערכה שלנו כי ה-API לא מחזיר אותו.</div>
              )}
            </div>
          )}
          <Table title="לפי מודול" lines={summary.byModule} label={(l) => MODULE_LABELS[l.key] || l.key} showBar />
          <Table title="לפי מודל" lines={summary.byModel} label={(l) => l.key} />
          <Table title="לפי יום" lines={summary.byDay} label={(l) => l.key} showBar />
          <section style={card}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
              <h3 style={{ margin: 0, fontSize: 14, fontWeight: 800 }}>יומן קריאות אחרונות (עם כל הפרטים)</h3>
              <select
                value={moduleFilter}
                onChange={(e) => setModuleFilter(e.currentTarget.value)}
                aria-label="סינון לפי מודול"
                style={{ fontSize: 12.5, padding: '4px 8px', borderRadius: 10, background: 'var(--surface-3, var(--surface-2))', color: 'inherit', border: '1px solid var(--border-subtle)' }}
              >
                <option value="">כל המודולים</option>
                {summary.byModule.map((m) => (
                  <option key={m.key} value={m.key}>
                    {MODULE_LABELS[m.key] || m.key}
                  </option>
                ))}
              </select>
            </div>
            {recent.length === 0 ? (
              <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>אין קריאות להצגה.</span>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {recent.map((e, i) => {
                  const id = `${e.at}-${i}`;
                  const open = openId === id;
                  return (
                    <div key={id} style={{ borderTop: i ? '1px solid var(--border-subtle)' : undefined, paddingTop: i ? 4 : 0 }}>
                      <button
                        type="button"
                        onClick={() => setOpenId(open ? null : id)}
                        aria-expanded={open}
                        style={{
                          width: '100%',
                          textAlign: 'right',
                          background: 'transparent',
                          border: 'none',
                          color: 'inherit',
                          fontFamily: 'inherit',
                          cursor: 'pointer',
                          padding: '4px 0',
                          display: 'grid',
                          gridTemplateColumns: 'auto 1fr auto',
                          gap: 8,
                          alignItems: 'center',
                          fontSize: 12.5,
                        }}
                      >
                        <span className="num-mono" dir="ltr" style={{ color: 'var(--text-muted)' }}>
                          {new Date(e.at).toLocaleString('he-IL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
                        </span>
                        <span style={{ fontWeight: 700 }}>
                          {e.ok ? '✓' : '✗'} {MODULE_LABELS[e.module] || e.module}
                          <span style={{ fontWeight: 500, color: 'var(--text-2)' }}>
                            {' · '}
                            {e.model}
                            {e.errorKind ? ` · ${e.errorKind}` : ''}
                          </span>
                        </span>
                        <span className="num-mono" dir="ltr">
                          {usd(e.costUsd)}
                        </span>
                      </button>
                      {open && (
                        <div style={{ fontSize: 12, color: 'var(--text-2)', display: 'flex', flexDirection: 'column', gap: 4, padding: '2px 0 8px' }}>
                          <div>
                            קלט {tok(e.inputTokens + e.toolTokens)}
                            {e.toolTokens ? ` (מזה ${tok(e.toolTokens)} תוצאות חיפוש)` : ''} · פלט {tok(e.outputTokens)} · חשיבה {tok(e.thinkingTokens)} · חיפושים {e.searchQueries} · {(e.durationMs / 1000).toFixed(1)} שנ׳
                            {e.estimated ? ' · טוקנים מוערכים' : ''}
                          </div>
                          <div>
                            משתמש: {e.actorId ? resolveActorName(e.actorId) : 'מערכת / רקע'}
                            {e.actorRole ? ` (${ROLE_LABELS[e.actorRole] || e.actorRole})` : ''}
                            {e.requestId ? ` · בקשה ${e.requestId}` : ''}
                          </div>
                          <pre
                            dir="ltr"
                            style={{ margin: 0, padding: 8, borderRadius: 10, background: 'var(--surface-3, rgba(0,0,0,0.12))', fontSize: 11.5, whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: 220, overflow: 'auto' }}
                          >
                            {JSON.stringify(e.detail ?? {}, null, 2)}
                          </pre>
                          {(e.module === 'ai_lookup_barcode' || e.module === 'ai_lookup_text') && (
                            <span style={{ color: 'var(--text-muted)' }}>
                              הצעדים המלאים (פרומפט, חיפושים, מקורות, תשובה גולמית והחלטה על כל מועמד) מופיעים בלשונית &quot;מרכז AI&quot;.
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
          <Table
            title="המשתמשים היקרים ביותר"
            lines={summary.byActor}
            label={(l) => (l.key === 'system' ? 'מערכת / רקע' : resolveActorName(l.key))}
            sub={(l) => {
              const role = (l as AiUsageCostLine & { role?: string }).role;
              return role ? ROLE_LABELS[role] || role : undefined;
            }}
          />
        </>
      )}
    </div>
  );
}
