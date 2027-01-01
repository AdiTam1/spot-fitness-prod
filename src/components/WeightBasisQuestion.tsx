'use client';

import React from 'react';
import { SegmentedPill } from './ui/SegmentedPill';
import type { AiContextParams } from '@/types/nutrition';

type Basis = NonNullable<AiContextParams['reportedWeightBasis']>;

export const WEIGHT_BASIS_MISSING_MSG = 'ציינת משקל ובחרת כלי הגשה. בחר אם המשקל הוא של האוכל בלבד או כולל הכלי.';

/** With a serving tool picked: are the weights the user gives food only, or weighed together with the tool? */
export function WeightBasisQuestion({
  value,
  onChange,
  emptyWeightGrams,
}: {
  value: Basis | undefined;
  onChange: (v: Basis) => void;
  emptyWeightGrams?: number;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <span style={{ fontSize: 12.5, color: 'var(--text-2)' }}>אם ציינת או הערכת משקל, הוא:</span>
      <SegmentedPill<Basis | ''>
        ariaLabel="האם המשקל כולל את כלי ההגשה"
        size="sm"
        value={value ?? ''}
        onChange={(v) => v && onChange(v)}
        options={[
          { value: 'food-only', label: 'אוכל בלבד' },
          { value: 'with-tool', label: 'כולל הכלי' },
        ]}
      />
      {value === 'with-tool' && (
        <span style={{ fontSize: 12, lineHeight: 1.45, color: 'var(--text-2)' }}>
          {emptyWeightGrams
            ? `ה-AI יחסיר ${emptyWeightGrams} גרם, משקל הכלי הריק.`
            : 'משקל הכלי הריק לא שמור, ולכן ה-AI יעריך אותו. לדיוק, שקול את הכלי ריק ושמור בניהול הכלים.'}
        </span>
      )}
    </div>
  );
}
