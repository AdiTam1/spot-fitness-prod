'use client';

import React, { useMemo, useRef, useState } from 'react';
import { Modal } from '@mantine/core';
import { Download, FileText, Loader2, Sparkles } from 'lucide-react';
import type { TraineeProfile } from '@/types/nutrition';
import {
  EXPORT_MAX_TOTAL_DAYS,
  EXPORT_TIME_DISCLAIMER_HE,
  addDaysIso,
  validateExportRange,
  type MealExportChunk,
} from '@/lib/mealExport';
import { buildReportHtml } from '@/lib/mealExportHtml';
import { copyText, downloadTextFile, fetchTraineeExport } from '@/lib/mealExportClient';
import { buildPrompt, estimateTokens, templatesFor, toCompactText } from '@/lib/exportPrompts';

interface Props {
  opened: boolean;
  onClose: () => void;
  trainee: TraineeProfile | null;
  todayIso: string;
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

/**
 * Coach export of ONE trainee for a date range: JSON + standalone HTML report + ready AI prompts.
 * Data is fetched in <=31-day chunks from /api/export/trainee-meals; HTML/prompts are built in the browser.
 * (The 14-day roster window held by the dashboard has no history/timestamps, so it is not reused.)
 */
export function CoachMealExportModal({ opened, onClose, trainee, todayIso, onNotify }: Props) {
  const [from, setFrom] = useState(() => addDaysIso(todayIso, -6));
  const [to, setTo] = useState(todayIso);
  const [anonymizePrompt, setAnonymizePrompt] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [data, setData] = useState<MealExportChunk | null>(null);
  const [identified, setIdentified] = useState<MealExportChunk | null>(null);
  const [templateId, setTemplateId] = useState(templatesFor('coach')[0].id);
  const [embed, setEmbed] = useState(true);
  const [prompt, setPrompt] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  const validation = useMemo(() => validateExportRange(from, to, EXPORT_MAX_TOTAL_DAYS), [from, to]);
  const name = trainee?.name || 'trainee';

  const run = async (anonymize: boolean): Promise<MealExportChunk | null> => {
    if (!trainee || !validation.ok) return null;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    setProgress('');
    try {
      return await fetchTraineeExport({
        endpoint: '/api/export/trainee-meals',
        traineeId: trainee.id,
        from,
        to,
        anonymize,
        signal: ac.signal,
        onProgress: (d, t) => setProgress(`${d}/${t}`),
      });
    } catch (e) {
      if (!ac.signal.aborted) onNotify(e instanceof Error ? e.message : 'הייצוא נכשל', true);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const ensureIdentified = async () => {
    if (identified && identified.range.from === from && identified.range.to === to) return identified;
    const d = await run(false);
    if (d) setIdentified(d);
    return d;
  };

  const base = `spot-${from}_${to}`;

  const exportJson = async () => {
    const d = await ensureIdentified();
    if (!d) return;
    downloadTextFile(`${base}.json`, JSON.stringify(d), 'application/json');
  };
  const exportHtml = async () => {
    const d = await ensureIdentified();
    if (!d) return;
    downloadTextFile(`${base}.html`, buildReportHtml(d), 'text/html');
    onNotify('הדו"ח נשמר. אפשר לשלוח אותו למתאמן בוואטסאפ/מייל כקובץ.');
  };
  const makePrompt = async () => {
    // Prompt flow defaults to an ANONYMIZED fetch (no name/email/phone) unless the coach opts in.
    const d = await run(anonymizePrompt);
    if (!d) return;
    setData(d);
    const tpl = templatesFor('coach').find((t) => t.id === templateId)!;
    const compact = embed ? toCompactText([d]) : undefined;
    setPrompt(
      buildPrompt({ template: tpl, from, to, anonymized: anonymizePrompt, embeddedData: compact })
    );
    if (!embed) downloadTextFile(`${base}${anonymizePrompt ? '-anon' : ''}.json`, JSON.stringify(d), 'application/json');
  };

  return (
    <Modal opened={opened} onClose={onClose} title={`ייצוא נתונים — ${name}`} centered size="lg" dir="rtl">
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }} dir="rtl">
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <label style={{ fontSize: 13 }}>
            מתאריך <input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} style={field} />
          </label>
          <label style={{ fontSize: 13 }}>
            עד תאריך <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} style={field} />
          </label>
        </div>
        {!validation.ok && <div style={{ color: 'var(--danger, #e5484d)', fontSize: 13 }}>{validation.messageHe}</div>}

        <div
          role="note"
          style={{ background: 'rgba(232,193,74,0.15)', border: '1px solid #e8c14a', borderRadius: 10, padding: '8px 10px', fontSize: 13 }}
        >
          {EXPORT_TIME_DISCLAIMER_HE}
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn-volt" disabled={busy || !validation.ok} onClick={exportHtml}
            style={{ padding: '8px 14px', fontWeight: 800, cursor: 'pointer', display: 'inline-flex', gap: 6, alignItems: 'center' }}>
            <FileText size={14} /> דו״ח HTML למתאמן
          </button>
          <button type="button" className="btn-surface" disabled={busy || !validation.ok} onClick={exportJson}
            style={{ padding: '8px 14px', fontWeight: 700, cursor: 'pointer', display: 'inline-flex', gap: 6, alignItems: 'center' }}>
            <Download size={14} /> JSON
          </button>
          {busy && (
            <span style={{ fontSize: 13, display: 'inline-flex', gap: 6, alignItems: 'center' }}>
              <Loader2 size={14} className="spin" /> טוען {progress}
            </span>
          )}
        </div>
        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          הדו"ח הוא קובץ עצמאי שנוצר בדפדפן שלך (ללא שמירה בשרת, ללא עלות אחסון). לשיתוף עם המתאמן — שלחו את הקובץ בוואטסאפ/מייל, או פתחו והדפיסו ל-PDF.
        </div>

        <hr style={{ border: 0, borderTop: '1px solid var(--border-subtle)', width: '100%' }} />
        <div style={{ fontWeight: 800, display: 'flex', gap: 6, alignItems: 'center' }}>
          <Sparkles size={15} /> פרומפט מוכן ל-AI חיצוני
        </div>
        <select value={templateId} onChange={(e) => setTemplateId(e.target.value)} style={field}>
          {templatesFor('coach').map((t) => (
            <option key={t.id} value={t.id}>{t.title} — {t.description}</option>
          ))}
        </select>
        <label style={{ fontSize: 13, display: 'flex', gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={embed} onChange={(e) => setEmbed(e.target.checked)} />
          הטמע את הנתונים בפרומפט (טקסט קומפקטי). אחרת יורד קובץ JSON לצירוף ידני.
        </label>
        <div
          role="alert"
          style={{ background: 'rgba(229,72,77,0.1)', border: '1px solid rgba(229,72,77,0.5)', borderRadius: 10, padding: '8px 10px', fontSize: 13 }}
        >
          <b>פרטיות:</b> הנתונים הם מידע בריאותי, והדבקתם בשירות AI חיצוני מעבירה אותם לצד שלישי. כברירת מחדל הם מיוצאים בלי שם, אימייל וטלפון.
          טקסט חופשי (למשל תיאור שהמתאמן כתב) עלול עדיין לכלול פרטים מזהים. השתמשו רק בשירות שמתאים למדיניות הפרטיות שלכם ושל המתאמן.
          <label style={{ display: 'flex', gap: 6, alignItems: 'center', marginTop: 6 }}>
            <input type="checkbox" checked={!anonymizePrompt} onChange={(e) => setAnonymizePrompt(!e.target.checked)} />
            אני מאשר/ת לכלול פרטים מזהים (שם, אימייל, טלפון) בפרומפט
          </label>
        </div>
        <button type="button" className="btn-surface" disabled={busy || !validation.ok} onClick={makePrompt}
          style={{ padding: '8px 14px', fontWeight: 700, cursor: 'pointer' }}>
          הפק פרומפט
        </button>
        {prompt && (
          <>
            <textarea readOnly value={prompt} rows={10} dir="rtl" style={{ ...field, fontFamily: 'inherit', width: '100%' }} />
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              גודל משוער: {estimateTokens(prompt).toLocaleString('he-IL')} טוקנים{data ? ` · ${data.days.length} ימים` : ''}
            </div>
            <button type="button" className="btn-volt" style={{ padding: '8px 14px', fontWeight: 800, cursor: 'pointer' }}
              onClick={async () => onNotify((await copyText(prompt)) ? 'הפרומפט הועתק ללוח' : 'לא ניתן להעתיק ללוח', false)}>
              העתק פרומפט
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}
