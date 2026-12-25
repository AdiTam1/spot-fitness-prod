'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Loader, Text } from '@mantine/core';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { DailyCardioLog, StepsOverride, TraineeActivityTargets, TraineeProfile } from '@/types/nutrition';
import { cardioTotalsForLogs, getWeeklyCardioMinutesTarget } from '@/lib/cardio';
import { addDaysIso, isDayBlockedForTrainee } from '@/lib/dateUtils';
import { getDeviceSteps, getEffectiveStepsOverride } from '@/lib/stepsOverride';
import { rosterLogsFrom } from '@/lib/traineeSanitize';
import { CardioLogCard } from './CardioLogCard';
import { StepsOverrideEditor } from './StepsOverrideEditor';

type SaveResult = { error?: string };

interface CoachDayActivityEditorProps {
  trainee: TraineeProfile;
  activityTargets: TraineeActivityTargets;
  today: string;
  onSetCardioLog: (traineeId: string, date: string, cardioLog: DailyCardioLog) => Promise<SaveResult>;
  onSetStepsOverride: (
    traineeId: string,
    date: string,
    override: Pick<StepsOverride, 'mode' | 'value'> | null
  ) => Promise<SaveResult>;
  /** Loads the trainee's full diary (the roster copy holds recent days only); false when it could not be loaded. */
  onLoadFullDiary?: (traineeId: string) => Promise<boolean | void> | boolean | void;
}

const dayTitle = (iso: string) =>
  new Date(`${iso}T12:00:00`).toLocaleDateString('he-IL', { weekday: 'long', day: 'numeric', month: 'numeric', year: 'numeric' });

/** Sunday-to-Saturday dates of the week that holds `iso`. */
const weekOf = (iso: string) => {
  const start = addDaysIso(iso, -new Date(`${iso}T12:00:00`).getDay());
  return Array.from({ length: 7 }, (_, i) => addDaysIso(start, i));
};

/** Coach dashboard: walks / runs and steps of any past day (or today) of one trainee. */
export function CoachDayActivityEditor({
  trainee,
  activityTargets,
  today,
  onSetCardioLog,
  onSetStepsOverride,
  onLoadFullDiary,
}: CoachDayActivityEditorProps) {
  const [date, setDate] = useState(today);
  const [diary, setDiary] = useState<'unknown' | 'loading' | 'ready' | 'failed'>('unknown');
  const [status, setStatus] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const day = trainee.logs?.[date];
  // An old day that is not held locally may be stored on the server: never show it as empty before the diary loaded.
  const needsDiary = !day && date < rosterLogsFrom(today);

  const loadDiary = useCallback(async () => {
    if (!onLoadFullDiary) return setDiary('ready');
    setDiary('loading');
    try {
      setDiary((await onLoadFullDiary(trainee.id)) === false ? 'failed' : 'ready');
    } catch {
      setDiary('failed');
    }
  }, [onLoadFullDiary, trainee.id]);

  useEffect(() => {
    if (needsDiary && diary === 'unknown') void loadDiary();
  }, [needsDiary, diary, loadDiary]);

  const goTo = (iso: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || iso > today) return;
    setStatus(null);
    setDate(iso);
  };

  const report = (out: SaveResult, okText: string) => {
    setStatus(out.error ? { kind: 'error', text: out.error } : { kind: 'ok', text: okText });
    return out;
  };

  const saveCardio = async (next: DailyCardioLog) => {
    setStatus(null);
    const out = report(await onSetCardioLog(trainee.id, date, next), 'ההליכה / ריצה עודכנה');
    // CardioLogCard keeps its form open (nothing typed is lost) when the save rejects
    if (out.error) throw new Error(out.error);
  };

  const saveSteps = async (override: Pick<StepsOverride, 'mode' | 'value'> | null) => {
    setStatus(null);
    const out = await onSetStepsOverride(trainee.id, date, override);
    // the steps editor shows its own error
    if (!out.error) report(out, 'הצעדים עודכנו');
    return out;
  };

  const week = cardioTotalsForLogs(trainee.logs, weekOf(date));
  const arrowStyle: React.CSSProperties = {
    width: 44,
    height: 44,
    padding: 0,
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
  };

  return (
    <div dir="rtl" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <button
          type="button"
          aria-label="יום קודם"
          className="btn-surface"
          onClick={() => goTo(addDaysIso(date, -1))}
          style={{ ...arrowStyle, cursor: 'pointer' }}
        >
          <ChevronRight size={18} />
        </button>
        <input
          type="date"
          aria-label="תאריך לעדכון"
          value={date}
          max={today}
          onChange={(e) => goTo(e.target.value)}
          style={{
            flex: 1,
            minWidth: 0,
            height: 44,
            borderRadius: 12,
            border: '1px solid var(--line)',
            background: 'var(--surface-2)',
            color: 'var(--text)',
            padding: '0 10px',
            fontSize: 16,
          }}
        />
        <button
          type="button"
          aria-label="יום הבא"
          className="btn-surface"
          disabled={date >= today}
          onClick={() => goTo(addDaysIso(date, 1))}
          style={{ ...arrowStyle, opacity: date >= today ? 0.45 : 1, cursor: date >= today ? 'not-allowed' : 'pointer' }}
        >
          <ChevronLeft size={18} />
        </button>
      </div>
      <Text size="sm" fw={700} data-testid="coach-day-title">
        {date === today ? `היום · ${dayTitle(date)}` : dayTitle(date)}
      </Text>
      {isDayBlockedForTrainee(date, trainee) && (
        <Text size="sm" c="dimmed">
          היום הזה חסום להזנה למתאמן. עדכון שלך כן יישמר.
        </Text>
      )}

      {needsDiary && diary === 'failed' ? (
        <Alert color="red" title="נתוני היום לא נטענו">
          <Button size="sm" variant="light" color="red" onClick={() => void loadDiary()}>
            נסה שוב
          </Button>
        </Alert>
      ) : needsDiary && diary !== 'ready' ? (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '16px 0' }}>
          <Loader size="sm" />
          <Text size="sm">טוען את נתוני היום…</Text>
        </div>
      ) : (
        <>
          <CardioLogCard
            key={`cardio:${date}`}
            log={day?.cardioLog}
            defaultMinutes={activityTargets.cardioTargetMinutes}
            weekMinutes={week.minutes}
            weekKm={week.km}
            weekTargetMinutes={getWeeklyCardioMinutesTarget(activityTargets)}
            onChange={saveCardio}
          />
          <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
            <span style={{ fontSize: 15, fontWeight: 600 }}>
              צעדים{' '}
              <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--text-2)' }}>
                (נשמרים כרגע: {typeof day?.steps === 'number' ? day.steps.toLocaleString('he-IL') : '—'})
              </span>
            </span>
            <StepsOverrideEditor
              key={`steps:${date}`}
              deviceSteps={getDeviceSteps(day)}
              override={getEffectiveStepsOverride(day)}
              onSave={saveSteps}
              onClear={() => saveSteps(null)}
            />
          </div>
        </>
      )}

      {status && (
        <Text size="sm" c={status.kind === 'ok' ? 'teal' : 'red'} role={status.kind === 'ok' ? 'status' : 'alert'}>
          {status.text}
        </Text>
      )}
    </div>
  );
}
