/**
 * Progress of the local Foodiepedia pull — safe to run in a second window while the scraper runs (read-only).
 *   npm run status:foodiepedia            (encyclopedia pages, the default)
 *   npm run status:foodiepedia -- --source=prices
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseXmlSitemapEntries } from '../src/lib/scrapers/catalogHash';
import { isFoodiepediaEncyclopediaUrl } from '../src/lib/scrapers/foodiepediaEncyclopedia';
import { isFoodiepediaProductUrl } from '../src/lib/scrapers/foodiepediaParser';
import type { FoodiepediaState } from '../src/lib/scrapers/foodiepediaCrawl';

const arg = (n: string, f?: string) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? f;
const dir = path.resolve(arg('out', '.data/foodiepedia')!);
const prices = arg('source', 'encyclopedia') === 'prices';
const inScope = prices ? isFoodiepediaProductUrl : isFoodiepediaEncyclopediaUrl;

const read = (f: string) => fs.readFileSync(path.join(dir, f), 'utf8');
const lines = (f: string) => {
  try {
    return read(f).split('\n').filter((l) => l.trim()).length;
  } catch {
    return 0;
  }
};

let state: FoodiepediaState = { version: 1, visited: {} };
try { state = JSON.parse(read('state.json')); } catch { console.log('No state.json yet (the scraper has not saved progress).'); }
let total = 0;
try { total = parseXmlSitemapEntries(read('sitemap.xml')).filter((e) => inScope(e.url)).length; } catch { /* no sitemap yet */ }

const mine = Object.entries(state.visited).filter(([u]) => inScope(u));
const by: Record<string, number> = {};
for (const [, v] of mine) by[v.result] = (by[v.result] ?? 0) + 1;
const times = mine.map(([, v]) => Date.parse(v.at)).filter(Number.isFinite).sort((a, b) => a - b);
const done = mine.length;
const ok = (by.item ?? 0);
const fmt = (n: number) => n.toLocaleString('en-US');

console.log(`Source: ${prices ? 'prices (/מחירים/)' : 'encyclopedia (/product/)'}`);
console.log(`Visited ${fmt(done)}${total ? ` / ${fmt(total)} (${((done / total) * 100).toFixed(1)}%)` : ''}`);
console.log(`  success (item)   ${fmt(ok)}`);
for (const k of ['invalid', 'partial', 'no_nutrition', 'gone', 'timeout', 'http_error', 'parse_error']) if (by[k]) console.log(`  ${k.padEnd(16)} ${fmt(by[k])}`);
console.log(`Files: items.jsonl ${fmt(lines('items.jsonl'))} lines, rejected.jsonl ${fmt(lines('rejected.jsonl'))}, partial.jsonl ${fmt(lines('partial.jsonl'))}`);
if (times.length) {
  const last = times[times.length - 1];
  const agoMin = (Date.now() - last) / 60000;
  console.log(`Last page saved: ${new Date(last).toLocaleString()} (${agoMin.toFixed(1)} min ago; progress is saved every 25 pages)`);
  // Rate from the most recent visits only, ignoring pauses > 5 min (earlier runs, sleep, stops).
  const recent = times.slice(-200);
  let activeMs = 0;
  let steps = 0;
  for (let i = 1; i < recent.length; i++) {
    const d = recent[i] - recent[i - 1];
    if (d > 0 && d <= 300_000) {
      activeMs += d;
      steps++;
    }
  }
  if (total && steps >= 20 && activeMs > 0) {
    const perHour = (steps / activeMs) * 3_600_000;
    console.log(`Rate ~${perHour.toFixed(0)} pages/hour (recent), ~${(Math.max(total - done, 0) / perHour).toFixed(1)} h left`);
  }
}
