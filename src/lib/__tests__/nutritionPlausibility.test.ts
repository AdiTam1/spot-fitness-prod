import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkPer100g, hasImpossibleValues, plausibilityWarning } from '../nutritionPlausibility';
import { broadestAgentPreset, buildAgentConnectionPrompt, buildMcpServerInstructions } from '../agentPrompt';

describe('nutrition plausibility', () => {
  it('normal foods pass (incl. water, oil, protein powder, a fibre-rich bar)', () => {
    for (const p of [
      { calories: 0, protein: 0, carbs: 0, fat: 0 },
      { calories: 884, protein: 0, carbs: 0, fat: 100 },
      { calories: 380, protein: 80, carbs: 8, fat: 4 },
      { calories: 15, protein: 0.7, carbs: 3.6, fat: 0.1 },
      { calories: 350, protein: 20, carbs: 40, fat: 12 },
    ]) assert.deepEqual(checkPer100g(p), [], JSON.stringify(p));
  });
  it('impossible values are refused, a big kcal/macro gap is only a warning', () => {
    assert.deepEqual(checkPer100g({ calories: 1200, protein: 0, carbs: 0, fat: 100 }), ['KCAL_ABOVE_PURE_FAT']);
    assert.ok(checkPer100g({ calories: 400, protein: 60, carbs: 40, fat: 10 }).includes('MACROS_ABOVE_100G'));
    assert.deepEqual(checkPer100g({ calories: 300, protein: 0.7, carbs: 3.6, fat: 0.1 }), ['KCAL_MACROS_MISMATCH'], 'a 300 kcal cucumber');
    assert.equal(hasImpossibleValues({ calories: 300, protein: 0.7, carbs: 3.6, fat: 0.1 }), false);
    assert.equal(hasImpossibleValues({ calories: -1, protein: 0, carbs: 0, fat: 0 }), true);
    assert.match(plausibilityWarning({ calories: 300, protein: 0.7, carbs: 3.6, fat: 0.1 })!, /nutrition label/);
    assert.equal(plausibilityWarning({ calories: 52, protein: 0.3, carbs: 14, fat: 0.2 }), undefined);
  });
});

describe('agent guidance', () => {
  it('the card prompt follows the broadest connected agent', () => {
    assert.equal(broadestAgentPreset([]), 'water_only');
    assert.equal(broadestAgentPreset(['water_only', 'full_access', 'diary_read']), 'full_access');
    assert.equal(broadestAgentPreset(['bogus', 'diary_read']), 'diary_read');
  });
  it('diary prompts ask to warn about implausible values and compare with the label', () => {
    for (const preset of ['diary_read', 'food_diary', 'full_access'] as const) {
      assert.match(buildAgentConnectionPrompt('https://x.test/api/mcp', 'en', preset), /value_warning[\s\S]*nutrition label/);
      assert.match(buildAgentConnectionPrompt('https://x.test/api/mcp', 'he', preset), /value_warning[\s\S]*טבלת הערכים התזונתיים/);
    }
  });
  it('server instructions follow the scopes', () => {
    const water = buildMcpServerInstructions(['water:write']);
    assert.match(water, /log_water/);
    assert.doesNotMatch(water, /add_food_item|value_warning|analyze_meal/);
    const read = buildMcpServerInstructions(['diary:read', 'foods:read'], 'https://x.test/llms.txt');
    assert.match(read, /value_warning/);
    assert.match(read, /https:\/\/x\.test\/llms\.txt/);
    assert.doesNotMatch(read, /idempotency_key|log_water/);
    const full = buildMcpServerInstructions(['water:write', 'diary:read', 'diary:write', 'foods:read', 'ai:use', 'media:write', 'chat:write']);
    assert.match(full, /coach_edit_decision_token/);
    assert.match(full, /commit_ai_analysis/);
    assert.ok(full.length < 3000, `instructions stay short (${full.length})`);
    assert.doesNotMatch(full, /Hebrew/);
  });
});

describe('connection prompt: conduct rules for every agent', () => {
  it('asks before acting, announces writes, never fixes on its own, labels own estimates, explains the setup first', async () => {
    const { buildAgentConnectionPrompt } = await import('../agentPrompt');
    for (const lang of ['he', 'en'] as const) {
      const full = buildAgentConnectionPrompt('https://x.test/api/mcp', lang, 'full_access');
      const water = buildAgentConnectionPrompt('https://x.test/api/mcp', lang, 'water_only');
      if (lang === 'en') {
        assert.match(full, /FIRST reply/);
        assert.match(full, /ask before using any SPOT tool/);
        assert.match(full, /Never delete, replace or "fix"/);
        assert.match(full, /not a nutrition expert/);
        assert.match(full, /never amounts/);
        assert.doesNotMatch(water, /search my saved meals/);
        assert.match(water, /Never delete, replace/);
      } else {
        assert.match(full, /התגובה הראשונה שלך/);
        assert.match(full, /לעולם אל תמחק, תחליף/);
        assert.match(full, /לא מומחה לתזונה/);
      }
    }
  });
});
