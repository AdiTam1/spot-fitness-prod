import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConflictDecisionDialog } from '../../components/ui/ConflictDecisionHost';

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
    assert.ok(coach.includes('&quot;ארוחת בוקר&quot;'));
    assert.ok(coach.includes('טען את הגרסה של המאמן'));
    const trainee = html({ editor: 'trainee' });
    assert.ok(trainee.includes('המתאמן עדכן את הארוחה בזמן שערכת אותה'));
    assert.ok(trainee.includes('טען את הגרסה של המתאמן'));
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
