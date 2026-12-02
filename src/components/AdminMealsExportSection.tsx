'use client';

import React, { useMemo, useRef, useState } from 'react';
import { Download, Loader2, Sparkles } from 'lucide-react';
import type { TraineeProfile } from '@/types/nutrition';
import {
  EXPORT_MAX_TOTAL_DAYS,
  EXPORT_MAX_TRAINEES,
  EXPORT_TIME_DISCLAIMER_HE,
  addDaysIso,
  validateExportRange,
  type MealExportChunk,
} from '@/lib/mealExport';
import { getTodayIso } from '@/data/israeliFoodCatalog';
import { copyText, downloadTextFile, fetchTraineeExport } from '@/lib/mealExportClient';
import { buildPrompt, estimateTokens, templatesFor, toCompactText } from '@/lib/exportPrompts';

interface Props {
  trainees: TraineeProfile[];
  onNotify: (msg: string, isError?: boolean) => void;
}

const field: React.CSSProperties = {
  padding: '8px 10px',
  borderRadius: 10,
  border: '1px solid var(--border-subtle)',
  background: 'var(--surface-2)',
  color: 'var(--text)',
  fontSize: 14,
};

/** Admin-only: meals JSON (+ AI saved-vs-final, suspicion flags) for chosen trainees/range, one request per trainee chunk. */
export function AdminMealsExportSection({ trainees, onNotify }: Props) {
  const today = getTodayIso(); // Israel date (UTC `toISOString` is yesterday between 00:00 and ~03:00 local)
  const [from, setFrom] = useState(addDaysIso(today, -6));
  const [to, setTo] = useState(today);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [identified, setIdentified] = useState(false);
  const [withTrace, setWithTrace] = useState(false);
  const [onlyFlagged, setOnlyFlagged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [result, setResult] = useState<MealExportChunk[] | null>(null);
  const [templateId, setTemplateId] = useState(templatesFor('admin')[0].id);
  const [prompt, setPrompt] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  const validation = useMemo(() => validateExportRange(from, to, EXPORT_MAX_TOTAL_DAYS), [from, to]);
  const shown = useMemo(
    () => trainees.filter((t) => !search.trim() || t.name.includes(search.trim())),
    [trainees, search]
  );

  const toggle = (id: string) =>
    setSelected((prev) => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id);
      else if (n.size < EXPORT_MAX_TRAINEES) n.add(id);
      else onNotify(`ניתן לבחור עד ${EXPORT_MAX_TRAINEES} מתאמנים בייצוא אחד`, true);
      return n;
    });

  const filterFlagged = (c: MealExportChunk): MealExportChunk => {
    if (!onlyFlagged) return c;
    const days = c.days
      .map((d) => ({ ...d, meals: d.meals.filter((m) => (m.flags?.length ?? 0) > 0) }))
      .filter((d) => d.meals.length > 0);
    return { ...c, days };
  };

  const run = async () => {
    if (!validation.ok || selected.size === 0) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    setPrompt('');
    const ids = [...selected];
    const out: MealExportChunk[] = [];
    try {
      for (let i = 0; i < ids.length; i++) {
        setProgress(`מתאמן ${i + 1}/${ids.length}`);
        const c = await fetchTraineeExport({
          endpoint: '/api/admin/meals-export',
          traineeId: ids[i],
          from,
          to,
          anonymize: !identified,
          trace: withTrace,
          signal: ac.signal,
        });
        out.push(filterFlagged(c));
      }
      setResult(out);
      onNotify(`הייצוא הושלם (${out.length} מתאמנים)`);
    } catch (e) {
      if (!ac.signal.aborted) onNotify(e instanceof Error ? e.message : 'הייצוא נכשל', true);
    } finally {
      setBusy(false);
      setProgress('');
    }
  };

  const stats = useMemo(() => {
    if (!result) return null;
    let meals = 0;
    let flagged = 0;
    for (const c of result) for (const d of c.days) for (const m of d.meals) {
      meals++;
      if (m.flags?.length) flagged++;
    }
    return { meals, flagged };
  }, [result]);

  const bundle = (r: MealExportChunk[]) => ({
    schema: 'spot-meal-export-bundle/1',
    anonymized: !identified,
    range: { from, to },
    timeDisclaimer: EXPORT_TIME_DISCLAIMER_HE,
    trainees: r,
  });

  const makePrompt = () => {
    if (!result) return;
    const tpl = templatesFor('admin').find((t) => t.id === templateId)!;
    setPrompt(
      buildPrompt({
        template: tpl,
        from,
        to,
        anonymized: !identified,
        traineeCount: result.length,
        embeddedData: toCompactText(result),
      })
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }} dir="rtl">
      <div style={{ fontWeight: 800 }}>ייצוא ארוחות לבדיקת פענוח AI (מנהל בלבד)</div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <label style={{ fontSize: 13 }}>מתאריך <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} style={field} /></label>
        <label style={{ fontSize: 13 }}>עד <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} style={field} /></label>
      </div>
      {!validation.ok && <div style={{ color: 'var(--danger, #e5484d)', fontSize: 13 }}>{validation.messageHe}</div>}
      <input placeholder="חיפוש מתאמן..." value={search} onChange={(e) => setSearch(e.target.value)} style={field} />
      <div style={{ display: 'flex', gap: 8, fontSize: 13 }}>
        <button type="button" className="btn-surface" style={{ padding: '4px 10px', cursor: 'pointer' }}
          onClick={() => setSelected(new Set(shown.slice(0, EXPORT_MAX_TRAINEES).map((t) => t.id)))}>בחר מוצגים</button>
        <button type="button" className="btn-surface" style={{ padding: '4px 10px', cursor: 'pointer' }} onClick={() => setSelected(new Set())}>נקה</button>
        <span style={{ alignSelf: 'center' }}>{selected.size} נבחרו (מקס׳ {EXPORT_MAX_TRAINEES})</span>
      </div>
      <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid var(--border-subtle)', borderRadius: 10, padding: 6 }}>
        {shown.map((t) => (
          <label key={t.id} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '3px 4px', fontSize: 14 }}>
            <input type="checkbox" checked={selected.has(t.id)} onChange={() => toggle(t.id)} /> {t.name}
          </label>
        ))}
      </div>
      <label style={{ fontSize: 13, display: 'flex', gap: 6 }}>
        <input type="checkbox" checked={withTrace} onChange={(e) => setWithTrace(e.target.checked)} />
        כלול פלט AI גולמי (trace) — זמין רק ל-250 העקבות האחרונות, מגדיל את הייצוא
      </label>
      <label style={{ fontSize: 13, display: 'flex', gap: 6 }}>
        <input type="checkbox" checked={onlyFlagged} onChange={(e) => setOnlyFlagged(e.target.checked)} />
        רק ארוחות עם דגל חשד
      </label>
      <label style={{ fontSize: 13, display: 'flex', gap: 6, color: identified ? '#e5484d' : undefined }}>
        <input type="checkbox" checked={identified} onChange={(e) => setIdentified(e.target.checked)} />
        כלול פרטים מזהים (שם/אימייל/טלפון). ברירת מחדל: אנונימי. אל תעביר נתונים מזהים ל-AI חיצוני.
      </label>
      <div style={{ background: 'rgba(232,193,74,0.15)', border: '1px solid #e8c14a', borderRadius: 10, padding: '8px 10px', fontSize: 13 }}>
        {EXPORT_TIME_DISCLAIMER_HE}
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <button type="button" className="btn-volt" disabled={busy || !validation.ok || selected.size === 0} onClick={run}
          style={{ padding: '8px 14px', fontWeight: 800, cursor: 'pointer' }}>
          {busy ? <Loader2 size={14} className="spin" /> : 'הפק ייצוא'}
        </button>
        {busy && <span style={{ fontSize: 13 }}>{progress}</span>}
        {busy && <button type="button" className="btn-surface" style={{ padding: '4px 10px', cursor: 'pointer' }} onClick={() => abortRef.current?.abort()}>בטל</button>}
      </div>
      {result && stats && (
        <>
          <div style={{ fontSize: 13 }}>
            {stats.meals} ארוחות · {stats.flagged} עם דגל חשד
          </div>
          <button type="button" className="btn-surface" style={{ padding: '8px 14px', fontWeight: 700, cursor: 'pointer', display: 'inline-flex', gap: 6, alignItems: 'center', width: 'fit-content' }}
            onClick={() => downloadTextFile(`spot-meals-${from}_${to}${identified ? '' : '-anon'}.json`, JSON.stringify(bundle(result)), 'application/json')}>
            <Download size={14} /> הורד JSON
          </button>
          <div style={{ fontWeight: 800, display: 'flex', gap: 6, alignItems: 'center' }}><Sparkles size={15} /> פרומפט ל-AI חיצוני</div>
          <select value={templateId} onChange={(e) => setTemplateId(e.target.value)} style={field}>
            {templatesFor('admin').map((t) => <option key={t.id} value={t.id}>{t.title} — {t.description}</option>)}
          </select>
          <button type="button" className="btn-surface" style={{ padding: '8px 14px', cursor: 'pointer', width: 'fit-content' }} onClick={makePrompt}>הפק פרומפט (נתונים קומפקטיים מוטמעים)</button>
          {prompt && (
            <>
              <textarea readOnly value={prompt} rows={10} dir="rtl" style={{ ...field, width: '100%' }} />
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>גודל משוער: {estimateTokens(prompt).toLocaleString('he-IL')} טוקנים. אם גדול מדי להדבקה — הורידו JSON וצרפו כקובץ.</div>
              <button type="button" className="btn-volt" style={{ padding: '8px 14px', fontWeight: 800, cursor: 'pointer', width: 'fit-content' }}
                onClick={async () => onNotify((await copyText(prompt)) ? 'הפרומפט הועתק' : 'לא ניתן להעתיק', false)}>העתק פרומפט</button>
            </>
          )}
        </>
      )}
    </div>
  );
}
