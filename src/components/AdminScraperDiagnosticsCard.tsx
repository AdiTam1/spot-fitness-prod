'use client';

import React, { useMemo, useState } from 'react';
import {
  Ban,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  ImageOff,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  ShieldOff,
  Trash2,
  X,
} from 'lucide-react';
import {
  ScraperDiagnosticsState,
  ScraperSkipReason,
  ScraperSkippedSampleEntry,
} from '@/types/nutrition';
import { SCRAPER_SKIPPED_REASON_LABELS } from '@/lib/scrapers/titleFilter';

interface AdminScraperDiagnosticsCardProps {
  diagnostics: ScraperDiagnosticsState | null;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onIgnoreTitle: (input: {
    title: string;
    sourceSiteId?: string;
    reason?: string;
  }) => Promise<void>;
  onRemoveIgnoredTitle: (normalizedTitle: string) => Promise<void>;
  onDismissSample: (sampleKey: string) => Promise<void>;
  onClearSamples: () => Promise<void>;
}

const REASON_BADGE_COLORS: Record<
  ScraperSkipReason,
  { bg: string; fg: string; border: string }
> = {
  no_nutrition_block: {
    bg: 'rgba(148, 163, 184, 0.14)',
    fg: 'var(--text-secondary)',
    border: 'rgba(148, 163, 184, 0.35)',
  },
  not_per_100g: {
    bg: 'rgba(250, 204, 21, 0.14)',
    fg: 'var(--warn-text)',
    border: 'rgba(250, 204, 21, 0.4)',
  },
  missing_macro_labels: {
    bg: 'rgba(251, 146, 60, 0.15)',
    fg: '#fb923c',
    border: 'rgba(251, 146, 60, 0.45)',
  },
  zero_calories_product: {
    bg: 'rgba(56, 189, 248, 0.14)',
    fg: '#38bdf8',
    border: 'rgba(56, 189, 248, 0.4)',
  },
  invalid_macro_values: {
    bg: 'rgba(255, 94, 126, 0.14)',
    fg: '#ff6b8b',
    border: 'rgba(255, 94, 126, 0.45)',
  },
  image_sync_failed: {
    bg: 'rgba(255, 94, 126, 0.14)',
    fg: '#ff6b8b',
    border: 'rgba(255, 94, 126, 0.45)',
  },
  waf_blocked: {
    bg: 'rgba(255, 94, 126, 0.16)',
    fg: '#ff6b8b',
    border: 'rgba(255, 94, 126, 0.5)',
  },
  http_error: {
    bg: 'rgba(250, 204, 21, 0.14)',
    fg: 'var(--warn-text)',
    border: 'rgba(250, 204, 21, 0.4)',
  },
  parse_error: {
    bg: 'rgba(250, 204, 21, 0.14)',
    fg: 'var(--warn-text)',
    border: 'rgba(250, 204, 21, 0.4)',
  },
};

function formatShortDateTime(iso?: string | null): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('he-IL', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

function SampleCard({
  sample,
  busyKey,
  onIgnoreTitle,
  onDismiss,
}: {
  sample: ScraperSkippedSampleEntry;
  busyKey: string | null;
  onIgnoreTitle: () => void;
  onDismiss: () => void;
}) {
  const [imgBroken, setImgBroken] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const badge = REASON_BADGE_COLORS[sample.reason] || REASON_BADGE_COLORS.parse_error;
  const macros = sample.extractedMacros;
  const hasPartialMacros =
    macros &&
    (macros.calories !== undefined && macros.calories !== null ||
      macros.protein !== undefined && macros.protein !== null ||
      macros.carbs !== undefined && macros.carbs !== null ||
      macros.fat !== undefined && macros.fat !== null);

  return (
    <div
      style={{
        padding: 12,
        borderRadius: 14,
        background: 'var(--surface-2)',
        border: '1px solid var(--border-subtle)',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start', minWidth: 220, flex: 1 }}>
          {sample.sourceImageUrl && !imgBroken ? (
            <img
              src={sample.sourceImageUrl}
              alt={sample.title}
              referrerPolicy="no-referrer"
              onError={() => setImgBroken(true)}
              style={{
                width: 48,
                height: 48,
                borderRadius: 10,
                objectFit: 'cover',
                flexShrink: 0,
                background: 'var(--card)',
                border: '1px solid var(--border-subtle)',
              }}
            />
          ) : sample.reason === 'image_sync_failed' ? (
            <div
              style={{
                width: 48,
                height: 48,
                borderRadius: 10,
                flexShrink: 0,
                background: 'var(--card)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--text-muted)',
              }}
            >
              <ImageOff size={18} />
            </div>
          ) : null}

          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 800,
                  padding: '2px 8px',
                  borderRadius: 999,
                  background: badge.bg,
                  color: badge.fg,
                  border: `1px solid ${badge.border}`,
                }}
              >
                {sample.reasonLabelHe || SCRAPER_SKIPPED_REASON_LABELS[sample.reason] || sample.reason}
              </span>
              <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)' }}>
                {sample.sourceSiteName}
              </span>
              {sample.seenCount > 1 && (
                <span className="num-mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  ×{sample.seenCount}
                </span>
              )}
              {typeof sample.httpStatus === 'number' && sample.httpStatus > 0 && (
                <span
                  className="num-mono"
                  style={{
                    fontSize: 11,
                    padding: '1px 6px',
                    borderRadius: 6,
                    background: 'var(--card)',
                    color: sample.httpStatus >= 400 ? '#ff6b8b' : 'var(--text-muted)',
                  }}
                >
                  HTTP {sample.httpStatus}
                </span>
              )}
            </div>

            <div style={{ fontSize: 13.5, fontWeight: 800, marginTop: 4, lineHeight: 1.35 }}>
              {sample.title}
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 4, fontSize: 11.5, color: 'var(--text-secondary)' }}>
              {sample.brand && <span>מותג: <strong>{sample.brand}</strong></span>}
              {sample.barcode && (
                <span className="num-mono">ברקוד: <strong>{sample.barcode}</strong></span>
              )}
              {sample.productCode && (
                <span className="num-mono">מק״ט: {sample.productCode}</span>
              )}
              {sample.packageText && <span>אריזה/תיאור: {sample.packageText}</span>}
              {sample.searchTerm && <span>מילת חיפוש: “{sample.searchTerm}”</span>}
              {sample.categoryText && <span>קטגוריה בדף: {sample.categoryText}</span>}
              {sample.subInfoText && <span>בסיס תזונה בדף: <strong>{sample.subInfoText}</strong></span>}
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          {sample.sourceUrl && (
            <a
              href={sample.sourceUrl}
              target="_blank"
              rel="noreferrer"
              className="btn-surface"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                padding: '5px 10px',
                fontSize: 11.5,
                fontWeight: 700,
                textDecoration: 'none',
                color: 'var(--text-primary)',
              }}
            >
              <span>עמוד מקור</span>
              <ExternalLink size={12} />
            </a>
          )}
          <button
            type="button"
            disabled={Boolean(busyKey)}
            onClick={onIgnoreTitle}
            className="btn-surface"
            title="לא לשמור יותר מוצר עם כותרת זהה ולא להציג אותו שוב בדגימות"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '5px 10px',
              fontSize: 11.5,
              fontWeight: 800,
              cursor: 'pointer',
              borderColor: 'rgba(255, 94, 126, 0.45)',
              color: '#ff6b8b',
            }}
          >
            {busyKey === `ignore:${sample.sampleKey}` ? (
              <Loader2 size={12} className="spot-spinner" />
            ) : (
              <ShieldOff size={12} />
            )}
            <span>אל תשמור שוב (חסום כותרת)</span>
          </button>
          <button
            type="button"
            disabled={Boolean(busyKey)}
            onClick={onDismiss}
            title="הסר דגימה זו מהרשימה (לא חוסם להרצות הבאות)"
            style={{
              padding: '5px 7px',
              borderRadius: 10,
              border: '1px solid var(--border-subtle)',
              background: 'var(--card)',
              color: 'var(--text-muted)',
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
            }}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {hasPartialMacros && (
        <div
          className="num-mono"
          style={{
            fontSize: 11.5,
            padding: '5px 9px',
            borderRadius: 9,
            background: 'var(--card)',
            border: '1px solid var(--border-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          ערכים שכן חולצו: קלוריות {macros?.calories ?? 'חסר'} · חלבון {macros?.protein ?? 'חסר'} ·
          פחמימה {macros?.carbs ?? 'חסר'} · שומן {macros?.fat ?? 'חסר'}
        </div>
      )}

      {sample.detailError && (
        <div style={{ fontSize: 11.5, color: '#ff6b8b', wordBreak: 'break-word' }}>
          שגיאה: {sample.detailError}
          {sample.sourceImageUrl ? ` (${sample.sourceImageUrl})` : ''}
        </div>
      )}

      {(sample.rawNutritionRows?.length || sample.rawPageSnippet) && (
        <div>
          <button
            type="button"
            onClick={() => setShowRaw((p) => !p)}
            style={{
              background: 'none',
              border: 'none',
              padding: 0,
              color: 'var(--accent-volt)',
              fontSize: 11.5,
              fontWeight: 700,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            {showRaw ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            <span>
              {showRaw
                ? 'הסתר נתונים גולמיים מהדף'
                : `הצג נתונים גולמיים מהדף (${sample.rawNutritionRows?.length || 0} שורות תזונה)`}
            </span>
          </button>

          {showRaw && (
            <div
              style={{
                marginTop: 6,
                padding: 8,
                borderRadius: 10,
                background: 'var(--card)',
                border: '1px solid var(--border-subtle)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                fontSize: 11.5,
              }}
            >
              {sample.rawNutritionRows && sample.rawNutritionRows.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {sample.rawNutritionRows.map((row, idx) => (
                    <span
                      key={`${row.label}-${idx}`}
                      className="num-mono"
                      style={{
                        padding: '2px 7px',
                        borderRadius: 8,
                        background: 'var(--surface-2)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      {row.label}: <strong>{row.valueText}</strong>
                    </span>
                  ))}
                </div>
              )}
              {sample.rawPageSnippet && (
                <div style={{ color: 'var(--text-muted)', lineHeight: 1.45, wordBreak: 'break-word' }}>
                  {sample.rawPageSnippet}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function AdminScraperDiagnosticsCard({
  diagnostics,
  loading,
  onRefresh,
  onIgnoreTitle,
  onRemoveIgnoredTitle,
  onDismissSample,
  onClearSamples,
}: AdminScraperDiagnosticsCardProps) {
  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<'samples' | 'ignored'>('samples');
  const [reasonFilter, setReasonFilter] = useState<string>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [manualBlockTitle, setManualBlockTitle] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const samples = diagnostics?.samples || [];
  const ignoredTitles = diagnostics?.ignoredTitles || [];
  const reasonCounts = diagnostics?.reasonCounts || {};
  const totalFailedInLastRun = Object.values(reasonCounts).reduce((s, n) => s + (Number(n) || 0), 0);

  const filteredSamples = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return samples.filter((s) => {
      if (reasonFilter !== 'all' && s.reason !== reasonFilter) return false;
      if (!q) return true;
      const hay = [s.title, s.brand, s.barcode, s.productCode, s.searchTerm, s.categoryText, s.detailError]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [samples, reasonFilter, searchTerm]);

  const filteredIgnored = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return ignoredTitles;
    return ignoredTitles.filter(
      (r) =>
        r.title.toLowerCase().includes(q) ||
        r.normalizedTitle.includes(q) ||
        (r.reason || '').toLowerCase().includes(q)
    );
  }, [ignoredTitles, searchTerm]);

  const wrapBusy = async (key: string, fn: () => Promise<void>) => {
    setBusyKey(key);
    try {
      await fn();
    } finally {
      setBusyKey(null);
    }
  };

  const handleManualAddIgnore = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = manualBlockTitle.trim();
    if (!clean) return;
    await wrapBusy('manual-ignore', async () => {
      await onIgnoreTitle({ title: clean, reason: 'הוספה ידנית בדאשבורד' });
      setManualBlockTitle('');
    });
  };

  return (
    <div className="pro-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 10,
          flexWrap: 'wrap',
        }}
      >
        <div
          onClick={() => setOpen((p) => !p)}
          style={{ cursor: 'pointer', flex: 1, minWidth: 240 }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Ban size={16} color="currentColor" />
            <strong style={{ fontSize: 13.5 }}>
              דוגמאות מוצרים שנדחו / נכשלו וחסימה לפי כותרת (&ldquo;אל תשמור שוב&rdquo;)
            </strong>
            <span
              className="num-mono"
              style={{
                fontSize: 11.5,
                fontWeight: 800,
                padding: '2px 8px',
                borderRadius: 999,
                background:
                  samples.length > 0 ? 'rgba(250, 204, 21, 0.14)' : 'var(--surface-2)',
                color: samples.length > 0 ? 'var(--warn-text)' : 'var(--text-muted)',
              }}
            >
              {samples.length} דוגמאות שמורות
            </span>
            <span
              className="num-mono"
              style={{
                fontSize: 11.5,
                fontWeight: 800,
                padding: '2px 8px',
                borderRadius: 999,
                background:
                  ignoredTitles.length > 0 ? 'rgba(255, 94, 126, 0.14)' : 'var(--surface-2)',
                color: ignoredTitles.length > 0 ? '#ff6b8b' : 'var(--text-muted)',
              }}
            >
              {ignoredTitles.length} כותרות חסומות
            </span>
          </div>

          <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
            {Object.keys(reasonCounts).length > 0 ? (
              <>
                סיכום סיבות אחרון ({totalFailedInLastRun.toLocaleString('he-IL')}):{' '}
                {Object.entries(reasonCounts)
                  .map(
                    ([k, v]) =>
                      `${SCRAPER_SKIPPED_REASON_LABELS[k as ScraperSkipReason] || k}: ${Number(v).toLocaleString('he-IL')}`
                  )
                  .join(' · ')}
                {(diagnostics?.ignoredSkippedCount || 0) > 0
                  ? ` · דולגו עקב חסימת כותרת: ${diagnostics?.ignoredSkippedCount?.toLocaleString('he-IL')}`
                  : ''}
              </>
            ) : (
              'מוצרים שנפסלו בסנכרון שופרסל / R2 / סקרייפרים יוצגו כאן עם כל המידע מהעמוד ואפשרות חסימה קבועה לפי כותרת.'
            )}
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button
            type="button"
            disabled={loading || Boolean(busyKey)}
            onClick={() => void wrapBusy('refresh', onRefresh)}
            className="btn-surface"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '6px 10px',
              fontSize: 12,
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            {busyKey === 'refresh' || loading ? (
              <Loader2 size={13} className="spot-spinner" />
            ) : (
              <RefreshCw size={13} />
            )}
            <span>רענן</span>
          </button>
          <button
            type="button"
            onClick={() => setOpen((p) => !p)}
            className="btn-surface"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '6px 12px',
              fontSize: 12,
              fontWeight: 800,
              cursor: 'pointer',
            }}
          >
            {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            <span>{open ? 'צמצם' : 'פתח לבדיקה וסינון'}</span>
          </button>
        </div>
      </div>

      {open && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, borderTop: '1px solid var(--border-subtle)', paddingTop: 12 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => setActiveTab('samples')}
                className="btn-surface"
                style={{
                  padding: '6px 12px',
                  fontSize: 12.5,
                  fontWeight: 800,
                  cursor: 'pointer',
                  borderColor: activeTab === 'samples' ? 'var(--accent-volt)' : undefined,
                  color: activeTab === 'samples' ? 'var(--accent-volt)' : undefined,
                }}
              >
                דוגמאות שנדחו / נכשלו ({samples.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('ignored')}
                className="btn-surface"
                style={{
                  padding: '6px 12px',
                  fontSize: 12.5,
                  fontWeight: 800,
                  cursor: 'pointer',
                  borderColor: activeTab === 'ignored' ? '#ff6b8b' : undefined,
                  color: activeTab === 'ignored' ? '#ff6b8b' : undefined,
                }}
              >
                רשימת התעלמות — אל תשמור שוב ({ignoredTitles.length})
              </button>
            </div>

            <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <div style={{ position: 'relative' }}>
                <Search
                  size={13}
                  style={{
                    position: 'absolute',
                    right: 9,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: 'var(--text-muted)',
                  }}
                />
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="חפש כותרת, ברקוד, מילת חיפוש..."
                  style={{
                    padding: '6px 28px 6px 10px',
                    borderRadius: 10,
                    border: '1px solid var(--border-subtle)',
                    background: 'var(--surface-2)',
                    color: 'var(--text-primary)',
                    fontSize: 12,
                    minWidth: 220,
                  }}
                />
              </div>

              {activeTab === 'samples' && samples.length > 0 && (
                <button
                  type="button"
                  disabled={Boolean(busyKey)}
                  onClick={() => void wrapBusy('clear-all', onClearSamples)}
                  className="btn-surface"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '6px 10px',
                    fontSize: 11.5,
                    fontWeight: 700,
                    color: 'var(--text-secondary)',
                    cursor: 'pointer',
                  }}
                >
                  <Trash2 size={12} />
                  <span>נקה דגימות</span>
                </button>
              )}
            </div>
          </div>

          {activeTab === 'samples' ? (
            <>
              {samples.length > 0 && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    onClick={() => setReasonFilter('all')}
                    style={{
                      padding: '3px 9px',
                      borderRadius: 999,
                      border: '1px solid var(--border-subtle)',
                      background: reasonFilter === 'all' ? 'var(--accent-volt)' : 'var(--surface-2)',
                      color: reasonFilter === 'all' ? '#000' : 'var(--text-secondary)',
                      fontSize: 11.5,
                      fontWeight: 800,
                      cursor: 'pointer',
                    }}
                  >
                    הכל ({samples.length})
                  </button>
                  {(Object.keys(SCRAPER_SKIPPED_REASON_LABELS) as ScraperSkipReason[]).map((rk) => {
                    const cnt = samples.filter((s) => s.reason === rk).length;
                    if (cnt === 0) return null;
                    const active = reasonFilter === rk;
                    return (
                      <button
                        key={rk}
                        type="button"
                        onClick={() => setReasonFilter(rk)}
                        style={{
                          padding: '3px 9px',
                          borderRadius: 999,
                          border: '1px solid var(--border-subtle)',
                          background: active ? 'var(--accent-volt)' : 'var(--surface-2)',
                          color: active ? '#000' : 'var(--text-secondary)',
                          fontSize: 11.5,
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        {SCRAPER_SKIPPED_REASON_LABELS[rk]} ({cnt})
                      </button>
                    );
                  })}
                </div>
              )}

              {filteredSamples.length === 0 ? (
                <div
                  style={{
                    padding: 18,
                    borderRadius: 12,
                    background: 'var(--surface-2)',
                    textAlign: 'center',
                    fontSize: 12.5,
                    color: 'var(--text-muted)',
                  }}
                >
                  אין כרגע דגימות שנדחו להצגה. בהרצת הסנכרון הבאה (שופרסל / Checkpoints / R2) יישמרו כאן דוגמאות מפורטות.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 540, overflowY: 'auto' }}>
                  {filteredSamples.map((sample) => (
                    <SampleCard
                      key={sample.sampleKey}
                      sample={sample}
                      busyKey={busyKey}
                      onIgnoreTitle={() =>
                        void wrapBusy(`ignore:${sample.sampleKey}`, () =>
                          onIgnoreTitle({
                            title: sample.title,
                            sourceSiteId: sample.sourceSiteId,
                            reason: sample.reasonLabelHe,
                          })
                        )
                      }
                      onDismiss={() =>
                        void wrapBusy(`dismiss:${sample.sampleKey}`, () =>
                          onDismissSample(sample.sampleKey)
                        )
                      }
                    />
                  ))}
                </div>
              )}
            </>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <form
                onSubmit={handleManualAddIgnore}
                style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}
              >
                <input
                  type="text"
                  value={manualBlockTitle}
                  onChange={(e) => setManualBlockTitle(e.target.value)}
                  placeholder="הוסף כותרת מדויקת לחסימה (למשל: גלילי נייר טואלט מולט 32 יח׳)"
                  style={{
                    flex: 1,
                    minWidth: 240,
                    padding: '7px 10px',
                    borderRadius: 10,
                    border: '1px solid var(--border-subtle)',
                    background: 'var(--surface-2)',
                    color: 'var(--text-primary)',
                    fontSize: 12.5,
                  }}
                />
                <button
                  type="submit"
                  disabled={!manualBlockTitle.trim() || Boolean(busyKey)}
                  className="btn-surface"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '7px 14px',
                    fontSize: 12.5,
                    fontWeight: 800,
                    cursor: 'pointer',
                  }}
                >
                  <Plus size={13} />
                  <span>הוסף לרשימת ההתעלמות</span>
                </button>
              </form>

              {filteredIgnored.length === 0 ? (
                <div
                  style={{
                    padding: 16,
                    borderRadius: 12,
                    background: 'var(--surface-2)',
                    textAlign: 'center',
                    fontSize: 12.5,
                    color: 'var(--text-muted)',
                  }}
                >
                  אין כותרות חסומות עדיין. לחיצה על &ldquo;אל תשמור שוב (חסום כותרת)&rdquo; תוסיף מוצרים לכאן ותמנע מהם לחזור בעתיד.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 420, overflowY: 'auto' }}>
                  {filteredIgnored.map((rule) => (
                    <div
                      key={rule.normalizedTitle}
                      style={{
                        padding: '8px 12px',
                        borderRadius: 10,
                        background: 'var(--surface-2)',
                        border: '1px solid var(--border-subtle)',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: 8,
                        flexWrap: 'wrap',
                      }}
                    >
                      <div style={{ minWidth: 200, flex: 1 }}>
                        <div style={{ fontSize: 13, fontWeight: 700 }}>{rule.title}</div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                          נוסף: {formatShortDateTime(rule.addedAt)}
                          {rule.reason ? ` · ${rule.reason}` : ''}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={Boolean(busyKey)}
                        onClick={() =>
                          void wrapBusy(`unignore:${rule.normalizedTitle}`, () =>
                            onRemoveIgnoredTitle(rule.normalizedTitle)
                          )
                        }
                        className="btn-surface"
                        style={{
                          padding: '4px 10px',
                          fontSize: 11.5,
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        בטל חסימה
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {diagnostics?.updatedAt && (
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              עודכן לאחרונה: {formatShortDateTime(diagnostics.updatedAt)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
