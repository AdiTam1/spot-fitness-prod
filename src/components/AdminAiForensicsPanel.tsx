'use client';

import React, { useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Database,
  FileCode2,
  Send,
  ShieldCheck,
} from 'lucide-react';
import type {
  AiGroundingSource,
  AiTraceForensics,
  AiTraceStepItem,
} from '@/types/nutrition';

const SOURCE_META_HE: Record<
  AiGroundingSource,
  { label: string; bg: string; fg: string }
> = {
  gemini: {
    label: 'Gemini מקורי',
    bg: 'rgba(59, 130, 246, 0.14)',
    fg: '#93c5fd',
  },
  custom_catalog: {
    label: 'מוצר אישי',
    bg: 'rgba(168, 85, 247, 0.16)',
    fg: '#d8b4fe',
  },
  local_catalog: {
    label: 'קטלוג מקומי',
    bg: 'rgba(34, 197, 94, 0.14)',
    fg: 'var(--ok-text)',
  },
  sql_lexical: {
    label: 'קטלוג SQL',
    bg: 'rgba(16, 185, 129, 0.14)',
    fg: '#6ee7b7',
  },
  sql_semantic_rrf: {
    label: 'חיפוש סמנטי RRF',
    bg: 'rgba(245, 158, 11, 0.16)',
    fg: 'var(--warn-text)',
  },
  water_lock: {
    label: 'נעילת מים 0 קק״ל',
    bg: 'rgba(14, 165, 233, 0.16)',
    fg: '#7dd3fc',
  },
  sanity_clamp: {
    label: 'בלימת שפיות!',
    bg: 'rgba(239, 68, 68, 0.18)',
    fg: 'var(--danger-text)',
  },
  deterministic_fallback: {
    label: 'גיבוי דטרמיניסטי',
    bg: 'rgba(245, 158, 11, 0.16)',
    fg: 'var(--warn-text)',
  },
};

interface AdminAiForensicsPanelProps {
  forensics?: AiTraceForensics;
  stepsTimeline?: AiTraceStepItem[];
  formatTimeHe: (iso: string) => string;
  onNotify?: (msg: string, isError?: boolean) => void;
  defaultOpenSections?: boolean;
}

export function AdminAiForensicsPanel({
  forensics,
  stepsTimeline = [],
  formatTimeHe,
  onNotify,
  defaultOpenSections = false,
}: AdminAiForensicsPanelProps) {
  const [showStepsDetailsIdx, setShowStepsDetailsIdx] = useState<number | null>(null);
  const [showPrompt, setShowPrompt] = useState<boolean>(defaultOpenSections);
  const [showRawOutput, setShowRawOutput] = useState<boolean>(defaultOpenSections);
  const [showAttempts, setShowAttempts] = useState<boolean>(
    Boolean((forensics?.geminiAttempts?.length || 0) > 1)
  );
  const [rawTab, setRawTab] = useState<'rawText' | 'parsedJson' | 'finalSnapshot'>(
    'parsedJson'
  );

  const decisions = forensics?.groundingDecisions || [];
  const sanityAdjustments = forensics?.sanityAdjustments || [];
  const sentParts = forensics?.sentPromptParts || [];
  const attempts = forensics?.geminiAttempts || [];

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify?.(`${label} הועתק ללוח`);
    } catch {
      onNotify?.('לא ניתן להעתיק ללוח בדפדפן זה', true);
    }
  };

  const fullPromptCopyText = sentParts
    .map((p) => {
      const header = `--- [${p.index + 1}] ${p.label} (${p.kind}, ${p.charCount} תווים) ---`;
      if (p.text) return `${header}\n${p.text}`;
      if (p.imageMeta) {
        return `${header}\n[IMAGE: ${p.imageMeta.mimeType}, ~${p.imageMeta.kb}KB, angle=${p.imageMeta.angle || 'unset'}, hash=${p.imageMeta.hash || ''}]`;
      }
      if (p.audioMeta) {
        return `${header}\n[AUDIO: ${p.audioMeta.mimeType}, ~${p.audioMeta.kb}KB]`;
      }
      return header;
    })
    .join('\n\n');

  const rawOutputText =
    rawTab === 'rawText'
      ? forensics?.rawGeminiResponseText || 'לא נשמר טקסט גולמי'
      : rawTab === 'parsedJson'
      ? JSON.stringify(forensics?.rawGeminiParsedJson ?? null, null, 2)
      : JSON.stringify(forensics?.finalResponseSnapshot ?? null, null, 2);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {/* התראת פער קלורי / בלימת שפיות אוטומטית */}
      {(forensics?.hasAnomalies || sanityAdjustments.length > 0) && (
        <div
          style={{
            padding: '8px 10px',
            borderRadius: 12,
            background: 'rgba(245, 158, 11, 0.14)',
            border: '1px solid rgba(245, 158, 11, 0.42)',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            fontSize: 12,
            color: 'var(--warn-text)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 800 }}>
            <AlertTriangle size={14} />
            <span>
              אזהרת ניטור אוטומטית: זוהה שינוי מאקרו חריג או הפעלת בלימת שפיות (
              {forensics?.anomalyCount || sanityAdjustments.length})
            </span>
          </div>
          {sanityAdjustments.map((adj, i) => (
            <div key={i} style={{ fontSize: 11.5 }}>
              • {adj}
            </div>
          ))}
        </div>
      )}

      {/* 1. מאזן מקורות ודריסות קטלוג (Gemini מול קטלוג מול סופי) */}
      {decisions.length > 0 && (
        <div
          style={{
            background: 'var(--card)',
            border: '1px solid var(--line)',
            borderRadius: 12,
            padding: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <div
            style={{
              fontSize: 12,
              fontWeight: 800,
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <Database size={13} />
            <span>מקור חישוב והחלטות Grounding לכל פריט ({decisions.length})</span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {decisions.map((dec, idx) => {
              const srcMeta = SOURCE_META_HE[dec.source] || SOURCE_META_HE.gemini;
              const deltaSign = dec.calorieDeltaPer100g > 0 ? '+' : '';
              return (
                <div
                  key={`${dec.path}-${idx}`}
                  style={{
                    padding: '7px 9px',
                    borderRadius: 10,
                    background: dec.isAnomalousDrift
                      ? 'rgba(239, 68, 68, 0.08)'
                      : 'var(--surface-2)',
                    border: dec.isAnomalousDrift
                      ? '1px solid rgba(239, 68, 68, 0.35)'
                      : '1px solid var(--line)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                    fontSize: 11.5,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 6,
                      flexWrap: 'wrap',
                    }}
                  >
                    <span style={{ fontWeight: 700, color: 'var(--text)' }}>
                      {dec.parentName ? `${dec.parentName} ← ` : ''}
                      {dec.itemName} ({Math.round(dec.grams)}g)
                    </span>
                    <span
                      style={{
                        fontSize: 10.5,
                        fontWeight: 800,
                        padding: '2px 7px',
                        borderRadius: 999,
                        background: srcMeta.bg,
                        color: srcMeta.fg,
                      }}
                    >
                      {srcMeta.label}
                      {dec.matchScore ? ` · ציון ${Math.round(dec.matchScore)}` : ''}
                    </span>
                  </div>

                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: 10,
                      color: 'var(--text-2)',
                    }}
                  >
                    {dec.geminiPer100g && (
                      <span>
                        Gemini גולמי ל-100g:{' '}
                        <strong className="num-mono">
                          {dec.geminiPer100g.calories} קק״ל
                        </strong>{' '}
                        (ח:{dec.geminiPer100g.protein} פ:{dec.geminiPer100g.carbs} ש:
                        {dec.geminiPer100g.fat})
                      </span>
                    )}
                    <span>
                      סופי ל-100g:{' '}
                      <strong className="num-mono" style={{ color: 'var(--text)' }}>
                        {dec.finalPer100g.calories} קק״ל
                      </strong>{' '}
                      (ח:{dec.finalPer100g.protein} פ:{dec.finalPer100g.carbs} ש:
                      {dec.finalPer100g.fat})
                    </span>
                    {dec.calorieDeltaPer100g !== 0 && (
                      <span
                        className="num-mono"
                        style={{
                          fontWeight: 800,
                          color: dec.isAnomalousDrift
                            ? 'var(--danger-text)'
                            : 'var(--warn-text)',
                        }}
                      >
                        פער: {deltaSign}
                        {dec.calorieDeltaPer100g} קק״ל/100g
                      </span>
                    )}
                  </div>

                  {dec.matchedCatalogName && (
                    <div style={{ color: 'var(--text-2)', fontSize: 11 }}>
                      הותאם למוצר: <strong dir="auto">{dec.matchedCatalogName}</strong>{' '}
                      <span className="num-mono" dir="ltr">
                        ({dec.matchedCatalogId})
                      </span>
                    </div>
                  )}
                  {dec.reason && (
                    <div style={{ color: 'var(--warn-text)', fontSize: 11 }}>
                      סיבה: {dec.reason}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* 2. שלבי עיבוד AI מפורטים */}
      {stepsTimeline.length > 0 && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 5,
            background: 'var(--card)',
            border: '1px solid var(--line)',
            borderRadius: 12,
            padding: 10,
          }}
        >
          <div
            style={{
              fontSize: 12,
              fontWeight: 800,
              display: 'flex',
              alignItems: 'center',
              gap: 5,
            }}
          >
            <Clock size={13} />
            <span>שלבי עיבוד בדרך ({stepsTimeline.length})</span>
          </div>
          {stepsTimeline.map((st, idx) => {
            const hasDetails = st.details !== undefined;
            const detailsOpen = showStepsDetailsIdx === idx;
            return (
              <div key={`${st.stage}-${idx}`} style={{ fontSize: 12 }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                    color:
                      st.status === 'error'
                        ? 'var(--danger-text)'
                        : st.status === 'warn'
                        ? 'var(--warn-text)'
                        : 'var(--text-2)',
                  }}
                >
                  <span>
                    {idx + 1}. [{st.stage}] {st.summary}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    {hasDetails && (
                      <button
                        type="button"
                        onClick={() =>
                          setShowStepsDetailsIdx(detailsOpen ? null : idx)
                        }
                        className="btn-surface"
                        style={{
                          height: 22,
                          padding: '0 7px',
                          fontSize: 10.5,
                          cursor: 'pointer',
                        }}
                      >
                        {detailsOpen ? 'הסתר פירוט' : 'פרטים'}
                      </button>
                    )}
                    <span className="num-mono" dir="ltr" style={{ fontSize: 11 }}>
                      {formatTimeHe(st.timestamp)}
                    </span>
                  </div>
                </div>
                {detailsOpen && hasDetails && (
                  <pre
                    dir="ltr"
                    style={{
                      margin: '4px 0 2px',
                      padding: 8,
                      borderRadius: 8,
                      background: 'var(--surface-2)',
                      border: '1px solid var(--line)',
                      fontSize: 10.5,
                      maxHeight: 200,
                      overflow: 'auto',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {JSON.stringify(st.details, null, 2)}
                  </pre>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* 3. ניסיונות מול מודלים, שימוש בטוקנים וסטטוס תגובה */}
      {(attempts.length > 0 || forensics?.usageMetadata || forensics?.finishReason) && (
        <div
          style={{
            background: 'var(--card)',
            border: '1px solid var(--line)',
            borderRadius: 12,
            padding: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 6,
          }}
        >
          <button
            type="button"
            onClick={() => setShowAttempts((v) => !v)}
            style={{
              background: 'transparent',
              border: 0,
              padding: 0,
              color: 'var(--text)',
              fontFamily: 'inherit',
              fontSize: 12,
              fontWeight: 800,
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              cursor: 'pointer',
              width: '100%',
            }}
          >
            <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <ShieldCheck size={13} />
              <span>
                קריאות למודלי Gemini ({attempts.length})
                {forensics?.usageMetadata?.totalTokenCount
                  ? ` · ${forensics.usageMetadata.totalTokenCount} tokens`
                  : ''}
                {forensics?.finishReason ? ` · ${forensics.finishReason}` : ''}
              </span>
            </span>
            {showAttempts ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </button>

          {showAttempts && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 11.5 }}>
              {forensics?.usageMetadata && (
                <div className="num-mono" style={{ color: 'var(--text-2)' }} dir="ltr">
                  Tokens — prompt: {forensics.usageMetadata.promptTokenCount ?? '?'} |
                  candidates: {forensics.usageMetadata.candidatesTokenCount ?? '?'} |
                  thoughts: {forensics.usageMetadata.thoughtsTokenCount ?? 0} | total:{' '}
                  {forensics.usageMetadata.totalTokenCount ?? '?'}
                </div>
              )}
              {attempts.map((a, idx) => (
                <div
                  key={`${a.model}-${idx}`}
                  style={{
                    padding: '6px 8px',
                    borderRadius: 8,
                    background: 'var(--surface-2)',
                    border:
                      a.status === 'ok'
                        ? '1px solid rgba(34,197,94,0.3)'
                        : '1px solid rgba(239,68,68,0.35)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 3,
                  }}
                >
                  <div
                    className="num-mono"
                    dir="ltr"
                    style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}
                  >
                    <span>
                      #{idx + 1} {a.model} [{a.configMode}] — {a.status}
                    </span>
                    <span>{a.durationMs}ms</span>
                  </div>
                  {a.errorMessage && (
                    <div style={{ color: 'var(--danger-text)', fontSize: 11 }} dir="ltr">
                      {a.errorKind}: {a.errorMessage}
                    </div>
                  )}
                  {a.rawSnippet && (
                    <pre
                      dir="ltr"
                      style={{
                        margin: 0,
                        padding: 6,
                        background: 'var(--card)',
                        borderRadius: 6,
                        fontSize: 10.5,
                        maxHeight: 140,
                        overflow: 'auto',
                        whiteSpace: 'pre-wrap',
                      }}
                    >
                      {a.rawSnippet}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 4. הפרומפט המלא שנשלח למודל */}
      {(sentParts.length > 0 || forensics?.requestInputs) && (
        <div
          style={{
            background: 'var(--card)',
            border: '1px solid var(--line)',
            borderRadius: 12,
            padding: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <button
              type="button"
              onClick={() => setShowPrompt((v) => !v)}
              style={{
                background: 'transparent',
                border: 0,
                padding: 0,
                color: 'var(--text)',
                fontFamily: 'inherit',
                fontSize: 12,
                fontWeight: 800,
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                cursor: 'pointer',
              }}
            >
              <Send size={13} />
              <span>
                הפרומפט המלא שנשלח למודל ({sentParts.length} חלקים ·{' '}
                {forensics?.totalPromptChars ?? 0} תווים)
              </span>
              {showPrompt ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
            </button>
            {sentParts.length > 0 && (
              <button
                type="button"
                onClick={() => void copyText(fullPromptCopyText, 'הפרומפט המלא')}
                className="btn-surface"
                style={{
                  height: 26,
                  padding: '0 8px',
                  fontSize: 11,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  cursor: 'pointer',
                }}
              >
                <Copy size={11} /> העתק פרומפט
              </button>
            )}
          </div>

          {showPrompt && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {forensics?.requestInputs && (
                <div style={{ fontSize: 11 }}>
                  <div style={{ fontWeight: 700, color: 'var(--text-2)', marginBottom: 3 }}>
                    פרמטרי בקשה גולמיים מהקליינט:
                  </div>
                  <pre
                    dir="ltr"
                    style={{
                      margin: 0,
                      padding: 8,
                      borderRadius: 8,
                      background: 'var(--surface-2)',
                      border: '1px solid var(--line)',
                      fontSize: 10.5,
                      maxHeight: 160,
                      overflow: 'auto',
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                    }}
                  >
                    {JSON.stringify(forensics.requestInputs, null, 2)}
                  </pre>
                </div>
              )}

              {sentParts.map((part) => (
                <div
                  key={`${part.index}-${part.kind}`}
                  style={{
                    borderRadius: 10,
                    background: 'var(--surface-2)',
                    border: '1px solid var(--line)',
                    padding: 8,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      fontSize: 11,
                      fontWeight: 700,
                      color: 'var(--text-2)',
                    }}
                  >
                    <span>
                      #{part.index + 1} · {part.label}
                    </span>
                    <span className="num-mono" dir="ltr">
                      {part.charCount > 0 ? `${part.charCount} chars` : part.kind}
                    </span>
                  </div>
                  {part.text && (
                    <pre
                      dir="auto"
                      style={{
                        margin: 0,
                        fontFamily: 'inherit',
                        fontSize: 11.5,
                        lineHeight: 1.45,
                        color: 'var(--text)',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                        maxHeight: 260,
                        overflow: 'auto',
                      }}
                    >
                      {part.text}
                    </pre>
                  )}
                  {part.imageMeta && (
                    <div className="num-mono" dir="ltr" style={{ fontSize: 11, color: 'var(--text-2)' }}>
                      [Image attached: {part.imageMeta.mimeType}, ~{part.imageMeta.kb}KB,
                      angle={part.imageMeta.angle || 'unset'}, hash={part.imageMeta.hash || ''}]
                    </div>
                  )}
                  {part.audioMeta && (
                    <div className="num-mono" dir="ltr" style={{ fontSize: 11, color: 'var(--text-2)' }}>
                      [Audio attached: {part.audioMeta.mimeType}, ~{part.audioMeta.kb}KB]
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 5. תשובה גולמית מ-Gemini + JSON מפורק + תשובה סופית */}
      {(forensics?.rawGeminiResponseText !== undefined ||
        forensics?.rawGeminiParsedJson !== undefined ||
        forensics?.finalResponseSnapshot !== undefined) && (
        <div
          style={{
            background: 'var(--card)',
            border: '1px solid var(--line)',
            borderRadius: 12,
            padding: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 8,
            }}
          >
            <button
              type="button"
              onClick={() => setShowRawOutput((v) => !v)}
              style={{
                background: 'transparent',
                border: 0,
                padding: 0,
                color: 'var(--text)',
                fontFamily: 'inherit',
                fontSize: 12,
                fontWeight: 800,
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                cursor: 'pointer',
              }}
            >
              <FileCode2 size={13} />
              <span>תשובות גולמיות מ-Gemini והפלט הסופי</span>
              {showRawOutput ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
            </button>

            <button
              type="button"
              onClick={() => void copyText(rawOutputText, 'התשובה הגולמית')}
              className="btn-surface"
              style={{
                height: 26,
                padding: '0 8px',
                fontSize: 11,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 4,
                cursor: 'pointer',
              }}
            >
              <Copy size={11} /> העתק
            </button>
          </div>

          {showRawOutput && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {(
                  [
                    ['parsedJson', 'JSON גולמי מ-Gemini (לפני קטלוג)'],
                    ['rawText', 'טקסט גולמי שהתקבל מהמודל'],
                    ['finalSnapshot', 'פלט סופי שנשלח ללקוח'],
                  ] as const
                ).map(([tabKey, tabLabel]) => (
                  <button
                    key={tabKey}
                    type="button"
                    onClick={() => setRawTab(tabKey)}
                    className="btn-surface"
                    style={{
                      height: 26,
                      padding: '0 9px',
                      fontSize: 11,
                      fontWeight: 700,
                      cursor: 'pointer',
                      borderColor:
                        rawTab === tabKey ? 'var(--accent-orange-bright)' : 'var(--line)',
                      color:
                        rawTab === tabKey ? 'var(--accent-orange-bright)' : 'var(--text-2)',
                    }}
                  >
                    {tabLabel}
                  </button>
                ))}
              </div>

              <pre
                dir="ltr"
                style={{
                  margin: 0,
                  padding: 10,
                  borderRadius: 10,
                  background: 'var(--surface-2)',
                  border: '1px solid var(--line)',
                  fontSize: 11,
                  lineHeight: 1.45,
                  maxHeight: 340,
                  overflow: 'auto',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                }}
              >
                {rawOutputText}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
