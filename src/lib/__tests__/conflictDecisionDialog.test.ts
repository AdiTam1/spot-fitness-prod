import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConflictDecisionDialog } from '../../components/ui/ConflictDecisionDialog';

const html = (over: Partial<{ editor: 'coach' | 'trainee'; mealLabel?: string; waiting: number; busy: boolean }> = {}) =>
  renderToStaticMarkup(
    React.createElement(ConflictDecisionDialog, {
      request: { id: 1, key: 'k', editor: over.editor ?? 'coach', mealLabel: over.mealLabel },
      waiting: over.waiting ?? 0,
      busy: over.busy ?? false,
      onAnswer: () => {},
    })
  );

describe('ConflictDecisionDialog markup', () => {
  it('is a modal alert dialog with a dark scrim and exactly two ways out (no close button)', () => {
    const out = html();
    assert.match(out, /role="alertdialog"/);
    assert.match(out, /aria-modal="true"/);
    assert.match(out, /aria-labelledby="decision-title"/);
    assert.match(out, /aria-describedby="decision-body"/);
    assert.match(out, /rgba\(0, 0, 0, 0\.74\)/);
    assert.equal((out.match(/<button/g) || []).length, 2);
    assert.ok(!out.includes('aria-label="סגירה"'));
  });

  it('names the other side and the meal, per direction', () => {
    const coach = html({ editor: 'coach', mealLabel: 'ארוחת בוקר' });
    assert.ok(coach.includes('המאמן עדכן את הארוחה בזמן שערכת אותה'));
    assert.ok(coach.includes('&quot;ארוחת בוקר&quot;') || coach.includes('ארוחת בוקר'));
    assert.ok(coach.includes('הגרסה של המאמן תישאר העדכנית'));
    const trainee = html({ editor: 'trainee' });
    assert.ok(trainee.includes('המתאמן עדכן את הארוחה בזמן שערכת אותה'));
    assert.ok(trainee.includes('הגרסה של המתאמן תישאר העדכנית'));
    assert.ok(!trainee.includes('&quot;&quot;'));
  });

  it('tells the user that leaving the app loses nothing, shows the queue and locks the buttons while busy', () => {
    const out = html({ waiting: 2, busy: true });
    assert.ok(out.includes('אפשר גם לעזוב את האפליקציה'));
    assert.ok(out.includes('עוד 2 החלטות ממתינות'));
    assert.equal((out.match(/disabled=""/g) || []).length, 2);
    assert.ok(html({ waiting: 1 }).includes('עוד החלטה אחת ממתינה'));
  });
});

import { buildConflictDialogDetail, toLiteItems } from '../conflictDetail';
import { formatDayHe, formatTimeHe } from '../../components/ui/ConflictDecisionDialog';
import type { LoggedFoodItem } from '@/types/nutrition';

const food = (id: string, name: string, grams: number, kcal: number): LoggedFoodItem =>
  ({ id, name, grams, macros: { calories: kcal, protein: 12, carbs: 30, fat: 6 } }) as unknown as LoggedFoodItem;

describe('ConflictDecisionDialog details', () => {
  const detail = buildConflictDialogDetail({
    mealName: 'ארוחת בוקר',
    date: '2026-12-02',
    baseMeal: { items: [food('a', 'אורז', 100, 130), food('x', 'חביתה', 120, 180)], mealTime: '08:00' },
    mineItems: [food('a', 'אורז', 100, 130), food('x', 'חביתה', 120, 180), food('b', 'תפוח', 80, 50)],
    mineMealTime: '08:00',
    mineEditedAt: '2026-12-02T08:50:00.000Z',
    server: {
      mealTime: '08:30',
      items: toLiteItems([food('a', 'אורז', 200, 260), food('x', 'חביתה', 120, 180)]),
      updatedAt: '10:42',
      events: [
        {
          id: 'e1', timestamp: '2026-12-02T08:42:00.000Z', actorName: 'דנה המאמנת', actorRole: 'coach', kind: 'coach_edit',
          summary: 'המאמן דנה ערך את הארוחה',
          changes: [{ name: 'אורז', kind: 'updated', summary: '200g · 260 קק״ל', prevSummary: '100g · 130 קק״ל' }],
        },
      ],
    },
  });
  const html = renderToStaticMarkup(
    React.createElement(ConflictDecisionDialog, {
      request: { id: 1, key: 'k', editor: 'coach', mealLabel: 'ארוחת בוקר', detail },
      waiting: 0,
      busy: false,
      onAnswer: () => {},
    })
  );

  it('formats day and time in Israel time', () => {
    assert.match(formatDayHe('2026-12-02'), /02[./]12[./]2026/);
    assert.equal(formatTimeHe('2026-12-02T08:42:00.000Z'), '10:42');
    assert.equal(formatDayHe('nope'), '');
  });

  it('shows the meal, its day, who changed what and when, with before and after', () => {
    assert.ok(html.includes('ארוחת בוקר'));
    assert.match(html, /02[./]12[./]2026/);
    assert.ok(html.includes('מה שינה המאמן'));
    assert.ok(html.includes('דנה המאמנת'));
    assert.ok(html.includes('10:42'));
    assert.ok(html.includes('היה:') && html.includes('100g · 130 קק״ל'));
    assert.ok(html.includes('200g · 260 קק״ל'));
  });

  it('shows what the user changed, what it was before, and the whole meal in each version with totals', () => {
    assert.ok(html.includes('מה ערכת אתה'));
    assert.ok(html.includes('מה שהיה לפני העריכות'));
    assert.ok(html.includes('הגרסה שלך'));
    assert.ok(html.includes('הגרסה של המאמן'));
    for (const name of ['אורז', 'חביתה', 'תפוח']) assert.ok(html.includes(name), name);
    assert.ok(html.includes('360 קק״ל'), 'mine: 130 + 180 + 50');
    assert.ok(html.includes('440 קק״ל'), 'theirs: 260 + 180');
    assert.ok(html.includes('חדש'), 'the apple is marked as new in the user version');
  });

  it('promises the version that is not chosen is kept in the history, in both buttons, and still has only two buttons', () => {
    assert.ok(html.includes('הגרסה שלי תהיה העדכנית'));
    assert.ok(html.includes('הגרסה של המאמן תישמר בהיסטוריה וניתן יהיה להחזיר אותה'));
    assert.ok(html.includes('הגרסה שלי תישמר בהיסטוריה וניתן יהיה להחזיר אותה'));
    assert.ok(!html.includes('השינוי שלך לא יישמר'));
    assert.equal((html.match(/<button/g) || []).length, 2);
  });

  it('degrades gracefully without a base or without events', () => {
    const bare = buildConflictDialogDetail({ date: '2026-12-02', mineItems: [food('b', 'תפוח', 80, 50)] });
    const out = renderToStaticMarkup(
      React.createElement(ConflictDecisionDialog, {
        request: { id: 2, key: 'k2', editor: 'trainee', detail: bare },
        waiting: 0,
        busy: false,
        onAnswer: () => {},
      })
    );
    assert.ok(out.includes('הגרסה שלך מוצגת במלואה למטה'));
    assert.ok(out.includes('לא התקבל פירוט של העריכה'));
    assert.ok(!out.includes('מה שהיה לפני העריכות'));
  });

  it('shows the coach feedback that stays in the meal, and tags same-name items by id', () => {
    const d = buildConflictDialogDetail({
      date: '2026-12-02',
      baseMeal: { items: [food('a', 'אורז', 100, 130), food('b', 'אורז', 50, 65)] },
      mineItems: [food('a', 'אורז', 200, 260), food('b', 'אורז', 50, 65)],
      server: { items: [], events: [], feedback: { text: 'תוסיף חלבון', author: 'דנה' } },
    });
    const out = renderToStaticMarkup(
      React.createElement(ConflictDecisionDialog, { request: { id: 3, key: 'k3', editor: 'coach', detail: d }, waiting: 0, busy: false, onAnswer: () => {} })
    );
    assert.ok(out.includes('משוב המאמן (דנה)'));
    assert.ok(out.includes('המשוב נשאר בארוחה בכל מקרה'));
    assert.equal((out.match(/>שונה</g) || []).length, 1, 'only the changed one of the two same-name items is tagged');
  });
});
