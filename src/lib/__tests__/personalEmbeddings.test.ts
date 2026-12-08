/**
 * The worker backfill only helps if it writes the SAME cache keys the live searches read: MCP (from the trainee profile)
 * and the app search box (from the get_trainee_saved_meal_texts RPC, simulated here exactly as the SQL cuts and joins).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { customFoodEmbedText, embedKey, savedMealEmbedText, savedMealEmbedTextFromJoined } from '../personalSemantic';
import { personalEmbedKeys } from '../../workers/personalEmbeddingsEntry';

// get_trainee_saved_meal_texts: left(title, 90); string_agg(left(name, 60), ', ') over the first 12 items
const rpcRow = (p: { title: string; items: { name: string }[] }) => ({
  title: p.title.slice(0, 90),
  itemNames: p.items.slice(0, 12).map((i) => i.name.slice(0, 60)).join(', '),
});

describe('personal embedding keys', () => {
  const long = 'קציצות ברוטב עגבניות של סבתא, עם אורז לבן ותוספת סלט ירקות קצוץ דק, לחג ולשבת ולכל ימות השבוע';
  const preset = {
    id: 'p1',
    title: long,
    items: Array.from({ length: 15 }, (_, i) => ({ name: `${'רכיב ארוך מאוד '.repeat(6)}${i}, עם פסיק` })),
  };

  it('worker, MCP and the app search (RPC) produce the same key for a saved meal', () => {
    const worker = personalEmbedKeys({ savedMeals: [preset] as never, customFoods: [] })[0];
    const mcp = embedKey(savedMealEmbedText(preset.title, preset.items.map((i) => i.name)));
    const r = rpcRow(preset);
    const app = embedKey(savedMealEmbedTextFromJoined(r.title, r.itemNames));
    assert.equal(worker, mcp);
    assert.equal(worker, app);
  });

  it('personal foods and duplicates', () => {
    const keys = personalEmbedKeys({
      savedMeals: [preset, { ...preset, id: 'p2' }, { id: '', title: 'no id', items: [] }] as never,
      customFoods: [{ id: 'c1', name: 'חטיף חלבון ביתי' }, { id: 'c2', name: 'x' }] as never,
    });
    assert.equal(keys.length, 2, 'same text once; presets without id and 1-letter names are skipped');
    assert.ok(keys.includes(embedKey(customFoodEmbedText('חטיף חלבון ביתי'))));
  });
});
