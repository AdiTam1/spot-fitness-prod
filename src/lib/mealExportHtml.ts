/**
 * Client-side generator of the self-contained Hebrew RTL HTML report from the compact export JSON.
 * No external requests, inline CSS only, no images, print/PDF friendly, readable at phone width.
 * Pure string builder (no DOM) so it is unit-testable and never costs Fast Origin Transfer.
 */
import type { ExportDay, ExportMeal, MealExportChunk } from '@/lib/mealExport';

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const nf = (n: number | undefined, digits = 0): string =>
  n === undefined || !Number.isFinite(n)
    ? '—'
    : n.toLocaleString('he-IL', { maximumFractionDigits: digits, minimumFractionDigits: 0 });

/** Dates come from trainee-stored data (check-ins, weigh-ins), so the result is HTML-escaped. */
function fmtDate(iso: string): string {
  const [y, m, d] = String(iso ?? '').split('-');
  return escapeHtml(`${d}/${m}/${y}`);
}

function fmtDateTime(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return escapeHtml(iso);
  return d.toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem', dateStyle: 'short', timeStyle: 'short' });
}

const WEEKDAYS = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
function weekday(iso: string): string {
  return WEEKDAYS[new Date(`${iso}T00:00:00Z`).getUTCDay()];
}

const CSS = `
:root{color-scheme:light;--bg:#fff;--fg:#1c1c1e;--muted:#6b6b70;--line:#e3e3e8;--soft:#f6f6f8;--warn:#fff4d6;--warnLine:#e8c14a;--ok:#1d7a46;--bad:#b3261e}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Arial,sans-serif;padding:16px;max-width:900px;margin-inline:auto}
h1{font-size:22px;margin:0 0 4px}h2{font-size:18px;margin:24px 0 8px;border-bottom:2px solid var(--line);padding-bottom:4px}h3{font-size:16px;margin:0}
.muted{color:var(--muted);font-size:13px}
.disclaimer{background:var(--warn);border:1px solid var(--warnLine);border-radius:10px;padding:10px 12px;margin:12px 0;font-size:14px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin:8px 0}
.kv{background:var(--soft);border-radius:10px;padding:8px 10px}.kv b{display:block;font-size:12px;color:var(--muted);font-weight:600}
.day{border:1px solid var(--line);border-radius:12px;margin:12px 0;padding:10px 12px;break-inside:avoid}
.dayhead{display:flex;flex-wrap:wrap;justify-content:space-between;gap:6px;align-items:baseline}
.meal{border-top:1px dashed var(--line);margin-top:8px;padding-top:8px}
.mealhead{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px}
.times{font-size:12px;color:var(--muted)}
.chat{margin-top:8px;padding:6px 10px;background:var(--soft);border-radius:8px;font-size:13px}.chatline{margin:3px 0}.chatrole{font-weight:600}
table{width:100%;border-collapse:collapse;margin-top:6px;font-size:13.5px}
th,td{padding:4px 6px;text-align:right;border-bottom:1px solid var(--line);vertical-align:top}
th{font-size:12px;color:var(--muted);font-weight:600}td.n,th.n{text-align:left;direction:ltr;white-space:nowrap}
tr.sub td{color:var(--muted);font-size:12.5px}
.totals{font-weight:700}.over{color:var(--bad)}.under{color:var(--ok)}
.tablewrap{overflow-x:auto}
@media print{body{padding:0;font-size:12px}.day{page-break-inside:avoid}.noprint{display:none}}
@media (max-width:480px){body{padding:10px;font-size:14px}}
`;

function macroCells(m: { kcal: number; protein: number; carbs: number; fat: number }): string {
  return `<td class="n">${nf(m.kcal)}</td><td class="n">${nf(m.protein, 1)}</td><td class="n">${nf(m.carbs, 1)}</td><td class="n">${nf(m.fat, 1)}</td>`;
}

function mealHtml(meal: ExportMeal): string {
  const rows = meal.items
    .map((it) => {
      const sub = (it.components || [])
        .map(
          (c) =>
            `<tr class="sub"><td>↳ ${escapeHtml(c.name)}</td><td class="n">${nf(c.grams, 1)}</td>${macroCells(c)}</tr>`
        )
        .join('');
      // The unit text is the whole amount ("2 × פרוסה (30 גרם)"); a bare gram unit only repeats the weight column.
      const unit = it.unit && it.unit !== 'גרם' ? ` <span class="muted">(${escapeHtml(it.unit)})</span>` : '';
      return `<tr><td>${escapeHtml(it.name)}${unit}</td><td class="n">${nf(it.grams, 1)}</td>${macroCells(it)}</tr>${sub}`;
    })
    .join('');
  const times = [
    `שעה שנבחרה ע"י המשתמש: ${escapeHtml(meal.userTime || 'לא צוינה')}`,
    `תיעוד ראשון במערכת: ${fmtDateTime(meal.firstEventAt)}`,
    `עדכון אחרון: ${fmtDateTime(meal.lastUpdatedAt)}`,
  ].join(' · ');
  const chatHtml =
    meal.chatMessages && meal.chatMessages.length > 0
      ? `<div class="chat"><div class="muted">שיחה בארוחה:</div>${meal.chatMessages
          .map((m) => {
            const roleLabel = m.role === 'trainee' ? 'מתאמן' : m.role === 'admin' ? 'אדמין' : 'מאמן';
            const author = m.author ? `${escapeHtml(m.author)} (${roleLabel})` : roleLabel;
            return `<div class="chatline"><span class="chatrole">${author}</span> <span class="muted">(${fmtDateTime(m.at)})</span>: ${escapeHtml(m.text)}</div>`;
          })
          .join('')}</div>`
      : meal.coachFeedback
        ? `<div class="muted">משוב מאמן: ${escapeHtml(meal.coachFeedback)}</div>`
        : '';
  return `<div class="meal">
<div class="mealhead"><h3>${escapeHtml(meal.slotName)}</h3><span class="totals">${nf(meal.totals.kcal)} קק"ל</span></div>
<div class="times">${times}</div>
<div class="tablewrap"><table><thead><tr><th>פריט</th><th class="n">גרם</th><th class="n">קק"ל</th><th class="n">חלבון</th><th class="n">פחמ'</th><th class="n">שומן</th></tr></thead>
<tbody>${rows}<tr class="totals"><td>סה"כ ארוחה</td><td></td>${macroCells(meal.totals)}</tr></tbody></table></div>
${chatHtml}
</div>`;
}

function deltaCell(actual: number, target: number | undefined): string {
  if (!target) return '—';
  const diff = actual - target;
  const cls = diff > 0 ? 'over' : 'under';
  return `<span class="${cls}">${diff > 0 ? '+' : ''}${nf(diff, 1)}</span>`;
}

function dayHtml(day: ExportDay): string {
  const t = day.targets;
  const extras = [
    day.weightKg !== undefined ? `משקל: ${nf(day.weightKg, 1)} ק"ג` : '',
    day.steps !== undefined ? `צעדים: ${nf(day.steps)}` : '',
    day.sleepHours !== undefined ? `שינה: ${nf(day.sleepHours, 1)} ש'` : '',
    day.waterCups !== undefined ? `מים: ${escapeHtml(day.waterCups)}/${escapeHtml(day.waterGoal ?? '—')}` : '',
    day.workout?.completed ? `אימון: ${escapeHtml(day.workout.type || 'בוצע')}` : '',
    day.cardio?.completed ? `אירובי: ${escapeHtml(day.cardio.summary || day.cardio.mode || 'בוצע')}` : '',
    day.isObservationDay ? 'יום תשקיף' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const summary = t
    ? `<div class="tablewrap"><table><thead><tr><th></th><th class="n">קק"ל</th><th class="n">חלבון</th><th class="n">פחמ'</th><th class="n">שומן</th></tr></thead><tbody>
<tr><td>נאכל</td>${macroCells(day.totals)}</tr>
<tr><td>יעד</td>${macroCells(t)}</tr>
<tr><td>הפרש</td><td class="n">${deltaCell(day.totals.kcal, t.kcal)}</td><td class="n">${deltaCell(day.totals.protein, t.protein)}</td><td class="n">${deltaCell(day.totals.carbs, t.carbs)}</td><td class="n">${deltaCell(day.totals.fat, t.fat)}</td></tr>
</tbody></table></div>`
    : `<div class="totals">סה"כ יום: ${nf(day.totals.kcal)} קק"ל · חלבון ${nf(day.totals.protein, 1)} · פחמימות ${nf(day.totals.carbs, 1)} · שומן ${nf(day.totals.fat, 1)}</div>`;
  return `<section class="day"><div class="dayhead"><h3>יום ${weekday(day.date)} ${fmtDate(day.date)}</h3><span class="muted">${day.dayType === 'rest' ? 'יום מנוחה' : 'יום אימון'}</span></div>
${extras ? `<div class="muted">${extras}</div>` : ''}${summary}${day.meals.map(mealHtml).join('')}</section>`;
}

/** Builds the full standalone report document. Identified exports show the name; anonymized show the ref only. */
export function buildReportHtml(data: MealExportChunk): string {
  const tr = data.trainee;
  const title = `דו"ח תזונה — ${tr.anonymized ? tr.ref : tr.name || tr.ref}`;
  const daysWithMeals = data.days.filter((d) => d.meals.length > 0);
  const avg = (pick: (d: ExportDay) => number) =>
    daysWithMeals.length ? daysWithMeals.reduce((s, d) => s + pick(d), 0) / daysWithMeals.length : undefined;
  const weigh = (data.weighIns || [])
    .slice()
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((w) => `<tr><td>${fmtDate(w.date)}</td><td class="n">${nf(w.weightKg, 1)}</td></tr>`)
    .join('');
  const check = (data.weeklyCheckIns || [])
    .map(
      (c) =>
        `<tr><td>${fmtDate(c.date)}</td><td class="n">${c.weightKg > 0 ? nf(c.weightKg, 1) : '—'}</td><td class="n">${escapeHtml(c.energy)}/5</td><td class="n">${escapeHtml(c.hunger)}/5</td><td class="n">${escapeHtml(c.sleep)}/5</td><td>${escapeHtml(c.note || '')}</td></tr>`
    )
    .join('');
  const info = [
    ['מטרה', tr.goal],
    ['משקל נוכחי', tr.currentWeightKg !== undefined ? `${nf(tr.currentWeightKg, 1)} ק"ג` : undefined],
    ['משקל יעד', tr.targetWeightKg !== undefined ? `${nf(tr.targetWeightKg, 1)} ק"ג` : undefined],
    ['סטייה מותרת', tr.tolerancePercent !== undefined ? `${tr.tolerancePercent}%` : undefined],
    ['גיל', tr.age !== undefined ? String(tr.age) : undefined],
    ['גובה', tr.heightCm !== undefined ? `${tr.heightCm} ס"מ` : undefined],
    ['דגשי תזונה', tr.dietaryPreferences?.join(', ')],
    ['רגישויות / לא אוהב', tr.dislikedOrAllergies?.join(', ')],
  ]
    .filter(([, v]) => v)
    .map(([k, v]) => `<div class="kv"><b>${k}</b>${escapeHtml(v)}</div>`)
    .join('');

  return `<!doctype html>
<html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>${CSS}</style></head><body>
<h1>${escapeHtml(title)}</h1>
<div class="muted">טווח: ${fmtDate(data.range.from)} – ${fmtDate(data.range.to)} · הופק: ${fmtDateTime(data.generatedAt)}${tr.anonymized ? ' · ייצוא אנונימי' : ''}</div>
<div class="disclaimer" role="note"><b>הערה חשובה על שעות:</b> ${escapeHtml(data.timeDisclaimer)}</div>
<h2>פרטי מתאמן</h2><div class="grid">${info}</div>
<h2>סיכום תקופה</h2><div class="grid">
<div class="kv"><b>ימים עם תיעוד ארוחות</b>${daysWithMeals.length}</div>
<div class="kv"><b>ממוצע קק"ל ליום מתועד</b>${nf(avg((d) => d.totals.kcal))}</div>
<div class="kv"><b>ממוצע חלבון (ג')</b>${nf(avg((d) => d.totals.protein), 1)}</div>
<div class="kv"><b>ממוצע פחמימות (ג')</b>${nf(avg((d) => d.totals.carbs), 1)}</div>
<div class="kv"><b>ממוצע שומן (ג')</b>${nf(avg((d) => d.totals.fat), 1)}</div></div>
${weigh ? `<h2>שקילות</h2><div class="tablewrap"><table><thead><tr><th>תאריך</th><th class="n">ק"ג</th></tr></thead><tbody>${weigh}</tbody></table></div>` : ''}
${check ? `<h2>צ'ק-אין שבועי</h2><div class="tablewrap"><table><thead><tr><th>תאריך</th><th class="n">משקל</th><th class="n">אנרגיה</th><th class="n">רעב</th><th class="n">שינה</th><th>הערה</th></tr></thead><tbody>${check}</tbody></table></div>` : ''}
<h2>יומן ארוחות</h2>
${data.days.length ? data.days.map(dayHtml).join('') : '<p class="muted">אין נתונים בטווח שנבחר.</p>'}
<p class="muted">${escapeHtml(data.fieldNotes.micronutrients)}</p>
<p class="muted noprint">להדפסה / שמירה כ-PDF: Ctrl+P (או "שיתוף ← הדפס" בנייד).</p>
</body></html>`;
}
