import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchesByStem, normalizeMatchText, stemWord } from '../hebrewMatch';

describe('hebrewMatch', () => {
  it('normalizes final letters, niqqud and punctuation', () => {
    assert.equal(normalizeMatchText('  קְצִיצוֹת, ברוטב!  '), 'קציצות ברוטב');
    assert.equal(normalizeMatchText('לחם'), 'לחמ');
  });

  it('drops one common ending but keeps a 3-letter stem', () => {
    assert.equal(stemWord('קציצות'), 'קציצ');
    assert.equal(stemWord('קציצה'), 'קציצ');
    assert.equal(stemWord('ביצים'), 'ביצ');
    assert.equal(stemWord('בית'), 'בית', 'too short to strip');
    assert.equal(stemWord('rice'), 'rice');
  });

  const yes: [string, string][] = [
    ['קציצה', 'קציצות ברוטב עגבניות'],
    ['קציצות', 'קציצת בקר'],
    ['קצי', 'קציצות'],
    ['ביצה', 'חביתה משתי ביצים'],
    ['עגבניה', 'סלט עגבניות'],
    ['אורז עוף', 'אורז עם עוף'],
    ['Rice', 'basmati rice bowl'],
  ];
  const no: [string, string][] = [
    ['תפוח', 'תפוז'],
    ['אורז מלא', 'אורז עם עוף'],
    ['קובה', 'קציצות ברוטב'],
    ['', 'משהו'],
    ['א', 'אורז'],
  ];
  for (const [q, t] of yes) it(`"${q}" matches "${t}"`, () => assert.equal(matchesByStem(q, t), true));
  for (const [q, t] of no) it(`"${q}" does not match "${t}"`, () => assert.equal(matchesByStem(q, t), false));
});
