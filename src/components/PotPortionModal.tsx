'use client';

import { useEffect, useMemo, useState } from 'react';
import { Modal, TextInput } from '@mantine/core';
import { parseOptionalDecimal } from '@/lib/numericInput';
import { MAX_ITEM_GRAMS } from '@/lib/itemLimits';
import { buildPotPlateFromPreset, SavedMealLogPreset } from '@/lib/savedMealLog';

/**
 * Asks how many grams of a home pot went on the plate before the pot is added to a meal.
 * Every quick-add path of a pot preset opens this instead of adding the whole pot (docs/specs/DISH_GROUPING_SPEC.md A1).
 * No pre-filled weight on purpose: the trainee confirms a number they typed.
 */
export function PotPortionModal({
  preset,
  onClose,
  onConfirm,
  zIndex = 290,
}: {
  preset: SavedMealLogPreset | null;
  onClose: () => void;
  onConfirm: (preset: SavedMealLogPreset, servingGrams: number) => void;
  zIndex?: number;
}) {
  const [draft, setDraft] = useState('');
  useEffect(() => {
    setDraft('');
  }, [preset?.id]);

  const grams = parseOptionalDecimal(draft);
  const valid = grams !== undefined && grams > 0 && grams <= MAX_ITEM_GRAMS;
  const preview = useMemo(
    () => (preset && valid ? buildPotPlateFromPreset(preset, grams!) : null),
    [preset, valid, grams]
  );

  const confirm = () => {
    if (!preset || !valid) return;
    onConfirm(preset, grams!);
  };

  return (
    <Modal opened={Boolean(preset)} onClose={onClose} title="כמה שמת בצלחת?" zIndex={zIndex} centered>
      {preset && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <span style={{ fontSize: 12.5, color: 'var(--text-2)' }}>
            &quot;{preset.title}&quot; הוא מתכון סיר ביתי (סיר מוכן {Math.round(Number(preset.recipeYieldGrams))} גרם).
            רושמים רק את מה שבצלחת, לא את כל הסיר.
          </span>
          <TextInput
            label="שמתי בצלחת (ג׳)"
            dir="ltr"
            inputMode="decimal"
            data-autofocus
            value={draft}
            onChange={(e) => setDraft(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                confirm();
              }
            }}
            error={draft.trim() && !valid ? `נא להזין משקל בין 1 ל-${MAX_ITEM_GRAMS} גרם` : undefined}
          />
          {preview && (
            <div className="num-mono" style={{ fontSize: 12.5, color: 'var(--text)' }}>
              = <b>{preview.macros.calories} קק״ל</b> · ח׳ {preview.macros.protein}g · פ׳ {preview.macros.carbs}g · ש׳{' '}
              {preview.macros.fat}g
            </div>
          )}
          <button
            type="button"
            disabled={!valid}
            onClick={confirm}
            className="btn-volt"
            style={{ height: 46, fontSize: 15, fontWeight: 700, cursor: valid ? 'pointer' : 'not-allowed' }}
          >
            {valid ? `הוסף מנת צלחת (${Math.round(grams!)}g)` : 'הוסף מנת צלחת'}
          </button>
        </div>
      )}
    </Modal>
  );
}
