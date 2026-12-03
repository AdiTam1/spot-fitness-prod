import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { containsKeywordPhrase, matchesKeywordWord, smartHebrewMealParser, tokenizeMealText } from '../mealTextFallback';

const names = (text: string) => smartHebrewMealParser(text, 'ai-text').map((i) => i.name);

describe('mealTextFallback whole-word matching', () => {
  it('does not match keywords inside other words', () => {
    assert.equal(matchesKeywordWord('דגנים', 'דג'), false);
    assert.equal(matchesKeywordWord('חלבה', 'חלב'), false);
    assert.equal(matchesKeywordWord('פרוסת', 'פרו'), false);
    assert.equal(matchesKeywordWord('עופרת', 'עוף'), false);
  });
  it('still allows a Hebrew prefix and plural endings', () => {
    assert.equal(matchesKeywordWord('הדג', 'דג'), true);
    assert.equal(matchesKeywordWord('דגים', 'דג'), true);
    assert.equal(matchesKeywordWord('בחלב', 'חלב'), true);
    assert.equal(matchesKeywordWord('ביצים', 'ביצה'), false); // listed explicitly in the keyword map instead
  });
  it('matches multi-word phrases consecutively and ignores geresh', () => {
    assert.equal(containsKeywordPhrase(tokenizeMealText("קוטג׳ 3%"), "קוטג' 3"), true);
    assert.equal(containsKeywordPhrase(tokenizeMealText('גבינה לבנה 5%'), 'גבינה לבנה'), true);
    assert.equal(containsKeywordPhrase(tokenizeMealText('גבינה צהובה'), 'גבינה לבנה'), false);
  });
});

describe('smartHebrewMealParser', () => {
  it('parses a normal meal', () => {
    const items = smartHebrewMealParser('2 ביצים, 150 גרם אורז ופיתה', 'ai-text');
    assert.ok(items.some((i) => i.name.includes('ביצ')));
    const rice = items.find((i) => i.grams === 150);
    assert.ok(rice);
  });
  it('does not turn cereal into salmon or halva into milk', () => {
    assert.ok(!names('דגני בוקר').some((n) => /סלמון/.test(n)));
    assert.ok(!names('חלבה').some((n) => /חלב תנובה|חלב/.test(n) && !/חלבה/.test(n)));
  });
  it('does not turn a slice of cheese into a Danone Pro yogurt', () => {
    assert.ok(!names('פרוסת גבינה').some((n) => /דנונה|פרו/i.test(n)));
  });
  it('keeps a ו that belongs to the word, splits a real "and" before a known food', () => {
    const one = smartHebrewMealParser('גלידת וניל', 'ai-text');
    assert.ok(one.length <= 1);
    const two = smartHebrewMealParser('אורז ובננה', 'ai-text');
    assert.equal(two.length, 2);
  });
});
