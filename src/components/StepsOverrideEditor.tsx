'use client';

import React, { useEffect, useState } from 'react';
import { Button, Group, NumberInput, Radio, Stack, Text } from '@mantine/core';
import type { StepsOverride, StepsOverrideMode } from '@/types/nutrition';
import {
  clampSteps,
  computeEffectiveSteps,
  MAX_DAILY_STEPS,
  STEPS_OVERRIDE_MODE_LABELS,
  STEPS_OVERRIDE_MODES,
} from '@/lib/stepsOverride';

interface StepsOverrideEditorProps {
  /** Latest raw device reading for the day (undefined when nothing was synced). */
  deviceSteps?: number;
  /** The active override (a legacy manual day passes its implied 'fixed' value). */
  override?: Pick<StepsOverride, 'mode' | 'value'>;
  disabled?: boolean;
  onSave: (override: Pick<StepsOverride, 'mode' | 'value'>) => Promise<{ error?: string } | void> | void;
  onClear: () => Promise<{ error?: string } | void> | void;
}

const PREVIEW_MODE_TEXT: Record<StepsOverrideMode, string> = {
  fixed: 'מספר קבוע',
  atLeast: 'מינימום',
  add: 'תוספת',
};

const fmt = (n: number) => n.toLocaleString('he-IL');

/** Coach control: a step count plus how it combines with the device reading (fixed / at least / add). */
export function StepsOverrideEditor({ deviceSteps, override, disabled = false, onSave, onClear }: StepsOverrideEditorProps) {
  const [mode, setMode] = useState<StepsOverrideMode>(override?.mode ?? 'fixed');
  const [value, setValue] = useState<number | ''>(override ? override.value : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  // Reopened for another day / the stored override changed: start from what is stored.
  useEffect(() => {
    setMode(override?.mode ?? 'fixed');
    setValue(override ? override.value : '');
    setError('');
  }, [override?.mode, override?.value]);

  const numeric = value === '' ? null : clampSteps(value);
  const resulting = numeric === null ? null : computeEffectiveSteps(deviceSteps, { mode, value: numeric });

  const run = async (fn: () => Promise<{ error?: string } | void> | void) => {
    setBusy(true);
    setError('');
    try {
      const out = await fn();
      if (out && out.error) setError(out.error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack gap="xs" dir="rtl">
      <NumberInput
        label="מספר צעדים"
        placeholder="לדוגמה 3000"
        value={value}
        onChange={(v) => setValue(typeof v === 'number' ? v : v === '' ? '' : Number(v) || 0)}
        min={0}
        max={MAX_DAILY_STEPS}
        allowDecimal={false}
        allowNegative={false}
        thousandSeparator=","
        clampBehavior="strict"
        disabled={disabled || busy}
        inputMode="numeric"
      />
      <Radio.Group
        label="איך לחשב את הצעדים של היום"
        value={mode}
        onChange={(v) => setMode(v as StepsOverrideMode)}
      >
        <Stack gap={6} mt={6}>
          {STEPS_OVERRIDE_MODES.map((m) => (
            <Radio key={m} value={m} label={STEPS_OVERRIDE_MODE_LABELS[m]} disabled={disabled || busy} />
          ))}
        </Stack>
      </Radio.Group>
      <Text size="sm" c="dimmed" aria-live="polite">
        טלפון/שעון: <bdi dir="ltr">{typeof deviceSteps === 'number' ? fmt(deviceSteps) : '—'}</bdi>
        {' · '}
        {PREVIEW_MODE_TEXT[mode]}
        {numeric !== null ? (
          <>
            {' '}
            <bdi dir="ltr">{fmt(numeric)}</bdi>
            {' · '}
            סה״כ ליום: <bdi dir="ltr">{fmt(resulting ?? 0)}</bdi>
          </>
        ) : null}
      </Text>
      {error ? (
        <Text size="sm" c="red" role="alert">
          {error}
        </Text>
      ) : null}
      <Group gap="xs" justify="flex-start">
        <Button
          size="sm"
          disabled={disabled || numeric === null}
          loading={busy}
          onClick={() => numeric !== null && run(() => onSave({ mode, value: numeric }))}
        >
          שמור
        </Button>
        {override ? (
          <Button size="sm" variant="light" color="red" disabled={disabled || busy} onClick={() => run(onClear)}>
            הסר עדכון מאמן
          </Button>
        ) : null}
      </Group>
    </Stack>
  );
}
