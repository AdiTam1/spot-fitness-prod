'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Switch } from '@mantine/core';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Info,
  Loader2,
  RefreshCw,
  ServerCrash,
} from 'lucide-react';
import { ScraperCheckpointSummary } from '@/types/nutrition';
import {
  AUTO_REFRESH_INTERVAL_MS,
  autoRefreshMinutesLeft,
  decideAutoRefresh,
} from '@/lib/scrapers/autoRefresh';
import {
  evaluateWorkerHealth,
  OffDumpHealth,
  WorkerHealthLevel,
  WorkerSourceHealth,
} from '@/lib/scrapers/workerHealth';

interface Props {
  checkpoints: readonly ScraperCheckpointSummary[];
  /** All checkpoint sources expected to run nightly (Open Food Facts, scrapers, Shufersal). */
  sourceIds: readonly string[];
  labelFor: (sourceId: string) => string;
  /** Fetches fresh checkpoints (small payload). Enables the refresh button and the auto-refresh switch. */
  onRefresh?: () => Promise<void>;
}

const LEVEL_STYLE: Record<WorkerHealthLevel, { color: string; bg: string; label: string }> = {
  ok: { color: 'var(--ok-text)', bg: 'rgba(74, 222, 128, 0.12)', label: 'תקין' },
  warn: { color: 'var(--warn-text)', bg: 'rgba(250, 204, 21, 0.14)', label: 'דורש תשומת לב' },
  error: { color: 'var(--danger-text)', bg: 'rgba(255, 94, 126, 0.14)', label: 'יש שגיאות' },
};

function formatAgo(hours: number | null): string {
  if (hours === null) return 'מעולם';
  if (hours < 1) return 'לפני פחות משעה';
  if (hours < 48) return `לפני ${Math.round(hours)} שעות`;
  return `לפני ${Math.round(hours / 24)} ימים`;
}

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString('he-IL') : '—';
}

const OFF_DUMP_STATE: Record<OffDumpHealth['state'], { label: string; color: string }> = {
  never: { label: 'טרם רץ', color: 'var(--text-secondary)' },
  running: { label: 'רץ עכשיו', color: 'var(--accent)' },
  ok: { label: 'תקין', color: 'var(--ok-text)' },
  stale: { label: 'לא עודכן זמן רב', color: 'var(--warn-text)' },
  stalled: { label: 'נראה תקוע', color: 'var(--warn-text)' },
  error: { label: 'נכשל', color: 'var(--danger-text)' },
};

function OffDumpLine({ dump }: { dump: OffDumpHealth }) {
  const st = OFF_DUMP_STATE[dump.state];
  const ago = dump.lastRunAt ? formatAgo((Date.now() - Date.parse(dump.lastRunAt)) / 3600_000) : null;
  return (
    <div style={{ marginTop: 8, fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
      <strong>ייבוא Open Food Facts (Dump חודשי):</strong>{' '}
      <strong style={{ color: st.color }}>{st.label}</strong>
      {dump.state === 'never' ? (
        <> — עדיין לא הופעל (אופציונלי; ה-API של OFF חוסם בוטים אנונימיים)</>
      ) : (
        <>
          {' '}
          · {ago} (<bdi dir="ltr">{formatDate(dump.lastRunAt)}</bdi>) · {dump.savedCount.toLocaleString('he-IL')} נשמרו מתוך{' '}
          {dump.israeliProducts.toLocaleString('he-IL')} מוצרים ישראליים · {dump.rejectedCount.toLocaleString('he-IL')} נדחו
        </>
      )}
      {dump.message && <div style={{ color: st.color }}>{dump.message}</div>}
    </div>
  );
}

export function AdminWorkerHealthCard({ checkpoints, sourceIds, labelFor, onRefresh }: Props) {
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // Opt-in, not persisted: always starts off so a forgotten tab can never keep polling.
  const [autoSince, setAutoSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  // A ref (not the `refreshing` state) guards re-entrancy: the auto-refresh interval keeps the `refreshNow` of the
  // render that started it, so a state check there would stay frozen at whatever it was at that moment.
  const refreshingRef = useRef(false);

  const refreshNow = async () => {
    if (!onRefreshRef.current || refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    try {
      await onRefreshRef.current();
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  };

  useEffect(() => {
    if (autoSince === null) return;
    const timer = setInterval(() => {
      const t = Date.now();
      setNow(t);
      const decision = decideAutoRefresh({
        enabledAtMs: autoSince,
        nowMs: t,
        tabVisible: document.visibilityState === 'visible',
      });
      if (decision === 'expired') setAutoSince(null);
      else if (decision === 'refresh') void refreshNow();
    }, AUTO_REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSince]);

  const health = useMemo(() => evaluateWorkerHealth(checkpoints, sourceIds), [checkpoints, sourceIds]);
  const style = LEVEL_STYLE[health.level];
  const Icon = health.level === 'ok' ? CheckCircle2 : health.level === 'error' ? ServerCrash : AlertTriangle;

  const rowColor = (s: WorkerSourceHealth) =>
    s.state === 'error'
      ? 'var(--danger-text)'
      : s.state === 'expected_block' || s.state === 'never_ran'
        ? 'var(--text-secondary)'
        : 'var(--ok-text)';

  return (
    <div className="pro-card" style={{ padding: 16, borderColor: health.level === 'ok' ? 'var(--surface-2)' : style.color }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <Icon size={16} color={style.color} />
        <strong style={{ fontSize: 13.5 }}>בריאות Worker הלילי (Hetzner)</strong>
        <span
          style={{
            fontSize: 12.5,
            fontWeight: 800,
            padding: '2px 8px',
            borderRadius: 999,
            background: style.bg,
            color: style.color,
          }}
        >
          {style.label}
        </span>
        {onRefresh && (
          <span style={{ marginInlineStart: 'auto', display: 'inline-flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <button
              type="button"
              onClick={() => void refreshNow()}
              disabled={refreshing}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                background: 'transparent',
                border: '1px solid var(--line-2)',
                borderRadius: 999,
                padding: '2px 10px',
                color: 'var(--text-secondary)',
                cursor: refreshing ? 'default' : 'pointer',
                fontSize: 12.5,
              }}
            >
              {refreshing ? <Loader2 size={13} className="spot-spinner" /> : <RefreshCw size={13} />}
              רענן עכשיו
            </button>
            <Switch
              size="xs"
              checked={autoSince !== null}
              onChange={(e) => {
                const on = e.currentTarget.checked;
                setNow(Date.now());
                setAutoSince(on ? Date.now() : null);
                if (on) void refreshNow();
              }}
              label={
                autoSince !== null
                  ? `רענון אוטומטי (נכבה בעוד ${autoRefreshMinutesLeft(autoSince, now)} דק׳)`
                  : 'רענון אוטומטי (30 שנ׳, עד 20 דק׳)'
              }
              styles={{ label: { fontSize: 12.5, color: 'var(--text-secondary)' } }}
            />
          </span>
        )}
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          style={{
            marginInlineStart: onRefresh ? 0 : 'auto',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            background: 'transparent',
            border: 'none',
            color: 'var(--text-secondary)',
            cursor: 'pointer',
            fontSize: 12.5,
          }}
        >
          פירוט לפי מקור {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
        </button>
      </div>

      <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 6, lineHeight: 1.6 }}>
        {health.neverRan ? (
          <>
            לא נרשמה עדיין אף ריצה של ה-Worker הלילי (<bdi dir="ltr"><code>runner_host = hetzner-worker</code></bdi>). אם הוא
            אמור להיות פעיל — בדוק את ה-Scheduled Task ב-Coolify.
          </>
        ) : (
          <>
            ריצה אחרונה של ה-Worker: <strong>{formatAgo(health.hoursSinceWorkerRun)}</strong> (<bdi dir="ltr">{formatDate(health.lastWorkerRunAt)}</bdi>)
            {health.workerStale && (
              <strong style={{ color: 'var(--warn-text)' }}>
                {' '}
                · עברו יותר מ-36 שעות — ייתכן שהמשימה המתוזמנת ב-Coolify לא רצה
              </strong>
            )}
          </>
        )}
      </div>

      <OffDumpLine dump={health.offDump} />

      {health.errorSources.length > 0 && (
        <ul style={{ margin: '8px 0 0', paddingInlineStart: 18, fontSize: 12.5, color: 'var(--danger-text)', lineHeight: 1.6 }}>
          {health.errorSources.map((s) => (
            <li key={s.sourceId}>
              <strong>{labelFor(s.sourceId)}</strong>: {s.message}
            </li>
          ))}
        </ul>
      )}

      {health.expectedBlockedSources.length > 0 && (
        <div
          style={{
            marginTop: 8,
            fontSize: 12.5,
            color: 'var(--text-secondary)',
            display: 'flex',
            gap: 6,
            alignItems: 'flex-start',
            lineHeight: 1.55,
          }}
        >
          <Info size={14} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>
            {health.expectedBlockedSources.map((s) => labelFor(s.sourceId)).join(', ')}: חסום לשרת חו״ל כרגע — ינוסה שוב
            אוטומטית בסבב הבא / זמין דרך הסקריפט הביתי. לא משפיע על שאר המקורות.
          </span>
        </div>
      )}

      {open && (
        <div style={{ marginTop: 10, display: 'grid', gap: 4 }}>
          {health.sources.map((s) => (
            <div
              key={s.sourceId}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
                fontSize: 12,
                padding: '4px 0',
                borderBottom: '1px solid var(--border-subtle)',
              }}
            >
              <span style={{ color: rowColor(s), fontWeight: 700 }}>{labelFor(s.sourceId)}</span>
              <span style={{ color: 'var(--text-secondary)' }}>
                {s.state === 'never_ran' ? (
                  'טרם רץ'
                ) : (
                  <>
                    <bdi dir="ltr" className="num-mono">
                      {formatDate(s.lastRunAt)} · {s.runnerHost || 'db'}
                    </bdi>
                    {s.state === 'error' ? ' · שגיאה' : s.state === 'expected_block' ? ' · חסימה צפויה' : ''}
                  </>
                )}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
