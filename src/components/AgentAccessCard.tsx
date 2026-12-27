'use client';

/**
 * "חיבור סוכנים": lets a trainee create, list and disconnect personal agent tokens (MCP stage 1).
 * Renders nothing unless the server has the feature enabled (GET /api/agent-tokens answers 404 otherwise).
 * The raw token exists only in component state while the creation sheet shows it once; it is never stored,
 * logged, or put in the URL, and it is cleared when the sheet closes.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Bot, Check, Copy, Loader2, Plug, ShieldAlert, Trash2 } from 'lucide-react';
import { Switch } from '@mantine/core';
import { Sheet } from './ui/Sheet';
import { broadestAgentPreset, buildAgentConnectionPrompt, type AgentPromptLang } from '@/lib/agentPrompt';
import { AGENT_GUIDE_BODY, AGENT_GUIDE_TITLE, AGENT_GUIDE_UPDATE, AGENT_GUIDE_UPDATED_AT, AGENT_GUIDE_VERSION } from '@/lib/agentGuide';

interface AgentTokenView {
  id: string;
  name: string;
  preset: string;
  scopes: string[];
  createdAt: string;
  expiresAt?: string;
  lastUsedAt?: string;
  revokedAt?: string;
  active: boolean;
}

interface ListResponse {
  tokens: AgentTokenView[];
  accessDisabled: boolean;
  serverUrl: string;
}

const PRESET_LABELS: Record<string, string> = { water_only: 'מים בלבד', diary_read: 'קריאת יומן', food_diary: 'יומן מלא (קריאה וכתיבה)', full_access: 'גישה מלאה' };
type PresetId = 'water_only' | 'diary_read' | 'food_diary' | 'full_access';
const PRESET_OPTIONS: { id: PresetId; title: string; desc: string }[] = [
  { id: 'water_only', title: 'מים בלבד', desc: 'הסוכן יוכל רק להוסיף מים ליומן של היום. הוא לא יראה את הנתונים שלך.' },
  { id: 'diary_read', title: 'קריאת יומן', desc: 'הסוכן יראה את היומן שלך (ארוחות, מים, משקל, יעדים) ויחפש במאגר המזון, אבל לא ישנה שום דבר.' },
  { id: 'food_diary', title: 'יומן מלא (קריאה וכתיבה)', desc: 'קריאה, וגם הוספה והסרה של אוכל, מים, משקל, שינה ואימון. ביום של יותר מ־14 ימים אחורה הסוכן מבקש קודם את אישורך לתאריך. לא משנה סיסמה, תוכנית או הגדרות, ולא מוחק חשבון. כל שינוי באוכל נשמר בהיסטוריית הארוחה וניתן לבטל אותו.' },
  { id: 'full_access', title: 'גישה מלאה', desc: 'כל מה שביומן המלא, ובנוסף מועדפים, כלי הגשה ויחידות מידה, מוצרים אישיים והגדרות התראות (הפעלת התראות רק אם אישרת אותן במכשיר), ניתוח ארוחות והמלצות עם AI (מנצל את מכסת ה-AI שלך), העלאת תמונות, תמונות ארוחה, וצ׳אט עם המאמן (כולל שליחת הודעות בשמך ועריכות מאמן). עדיין בלי שינוי סיסמה, ניהול סוכנים או מחיקת חשבון.' },
];
const EXPIRY_OPTIONS = [
  { value: '', label: 'ללא תפוגה' },
  { value: '30', label: '30 יום' },
  { value: '90', label: '90 יום' },
  { value: '365', label: 'שנה' },
];

const inputStyle: React.CSSProperties = {
  width: '100%',
  height: 44,
  background: 'var(--bg-surface-2)',
  border: '1px solid var(--border-subtle)',
  borderRadius: 14,
  padding: '0 14px',
  color: 'var(--text-primary)',
  fontSize: 14,
  fontFamily: 'inherit',
  boxSizing: 'border-box',
};

const fmtDate = (iso?: string) => (iso ? new Date(iso).toLocaleDateString('he-IL') : '');
const fmtDateTime = (iso?: string) =>
  iso ? new Date(iso).toLocaleString('he-IL', { dateStyle: 'short', timeStyle: 'short' }) : '';

async function api(method: 'GET' | 'POST', body?: unknown) {
  const res = await fetch('/api/agent-tokens', {
    method,
    cache: 'no-store',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  let json: Record<string, unknown> = {};
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    // non-JSON error body
  }
  return { ok: res.ok, status: res.status, json };
}

function CopyButton({ text, label, onCopied, onPressed, confirmText }: { text: string; label: string; onCopied?: () => void; onPressed?: () => void; confirmText?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn-surface"
      onClick={async () => {
        if (confirmText && !window.confirm(confirmText)) return;
        onPressed?.();
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          onCopied?.();
          window.setTimeout(() => setDone(false), 2000);
        } catch {
          // clipboard blocked: the text is selectable in the box above
        }
      }}
      style={{ height: 40, padding: '0 14px', display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer', fontFamily: 'inherit' }}
    >
      {done ? <Check size={14} /> : <Copy size={14} />}
      {done ? 'הועתק' : label}
    </button>
  );
}

function LangToggle({ lang, onChange }: { lang: AgentPromptLang; onChange: (l: AgentPromptLang) => void }) {
  return (
    <div role="group" aria-label="שפת ההוראות" style={{ display: 'inline-flex', gap: 4, background: 'var(--bg-surface-2)', borderRadius: 999, padding: 3 }}>
      {(['he', 'en'] as const).map((l) => (
        <button
          key={l}
          type="button"
          aria-pressed={lang === l}
          onClick={() => onChange(l)}
          style={{
            height: 30,
            padding: '0 14px',
            borderRadius: 999,
            border: 'none',
            fontSize: 12,
            fontWeight: 700,
            fontFamily: 'inherit',
            cursor: 'pointer',
            background: lang === l ? 'var(--text-primary)' : 'transparent',
            color: lang === l ? 'var(--bg)' : 'var(--text-2)',
          }}
        >
          {l === 'he' ? 'עברית' : 'English'}
        </button>
      ))}
    </div>
  );
}

const TOKEN_COPY_CONFIRM =
  'לפני ההעתקה: אסור להדביק את הטוקן בצ׳אט עם הסוכן (Claude, ChatGPT, Instinct או כל סוכן אחר).\nמדביקים אותו רק בשדה הסוד בהגדרות החיבור של הסוכן.\n\nאני מאשר/ת, להעתיק?';

interface AgentAccessCardProps {
  isCoachPreview?: boolean;
  /** Set while the news for a connected agent is unread. */
  guideNoticeVersion?: number;
  onGuideCopied?: (version: number) => void;
  /** Opened from the notice: bring the instructions into view once the card has loaded. */
  focused?: boolean;
  onFocused?: () => void;
}

export function AgentAccessCard({ isCoachPreview = false, guideNoticeVersion, onGuideCopied, focused = false, onFocused }: AgentAccessCardProps) {
  const guideRef = useRef<HTMLDivElement>(null);
  const [guideJustCopied, setGuideJustCopied] = useState(false);
  const [state, setState] = useState<'loading' | 'hidden' | 'ready'>('loading');
  const [data, setData] = useState<ListResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const [sheetOpen, setSheetOpen] = useState(false);
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState('');
  const [password, setPassword] = useState('');
  const [ack, setAck] = useState(false);
  const [preset, setPreset] = useState<PresetId>('water_only');
  const [promptCopied, setPromptCopied] = useState(false);
  const [promptSent, setPromptSent] = useState(false);
  const [formError, setFormError] = useState('');
  const [creating, setCreating] = useState(false);
  const [result, setResult] = useState<{ token: string; serverUrl: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [lang, setLang] = useState<AgentPromptLang>('he');

  const load = useCallback(async () => {
    try {
      const r = await api('GET');
      if (!r.ok) {
        setState('hidden'); // feature off (404) or not a trainee session
        return;
      }
      setData(r.json as unknown as ListResponse);
      setState('ready');
    } catch {
      setState('hidden');
    }
  }, []);

  useEffect(() => {
    if (!isCoachPreview) void load();
  }, [isCoachPreview, load]);

  useEffect(() => {
    if (!focused || state !== 'ready') return;
    // after the notifications sheet has closed and given the focus back
    const id = window.setTimeout(() => {
      guideRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      onFocused?.();
    }, 350);
    return () => window.clearTimeout(id);
  }, [focused, state, onFocused]);

  if (isCoachPreview || state !== 'ready' || !data) return null;

  const shown = data.tokens.filter((t) => !t.revokedAt);
  const activeCount = shown.filter((t) => t.active).length;
  // The update stays available after the notice is gone: the user may have copied it and never pasted it.
  const offerUpdate = Boolean(guideNoticeVersion) || shown.some((t) => t.active && t.scopes.includes('diary:write'));
  const cardPreset = broadestAgentPreset(shown.filter((t) => t.active).map((t) => t.preset));

  const guideCopied = () => {
    if (!guideNoticeVersion) return;
    setGuideJustCopied(true);
    // the version of the text this app really copied, which can be older than the server's
    onGuideCopied?.(AGENT_GUIDE_VERSION);
  };

  const act = async (body: Record<string, unknown>, confirmText?: string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    setError('');
    try {
      const r = await api('POST', body);
      if (!r.ok) setError(String(r.json.error || 'הפעולה נכשלה, נסה שוב'));
      await load();
    } catch {
      setError('שגיאת רשת, נסה שוב');
    } finally {
      setBusy(false);
    }
  };

  const resetSheet = () => {
    setSheetOpen(false);
    setResult(null); // the raw token leaves memory here
    setPassword('');
    setAck(false);
    setPromptCopied(false);
    setPromptSent(false);
    setPreset('water_only');
    setName('');
    setExpiry('');
    setFormError('');
    setCopied(false);
    void load();
  };

  const requestClose = () => {
    if (result && !copied && !window.confirm('הטוקן לא יוצג שוב. לסגור בלי להעתיק אותו?')) return;
    resetSheet();
  };

  const submit = async () => {
    setCreating(true);
    setFormError('');
    try {
      const r = await api('POST', {
        action: 'create',
        name: name.trim(),
        preset,
        password,
        acknowledgedNoPaste: ack,
        promptSentToAgent: promptSent,
        guideVersion: AGENT_GUIDE_VERSION,
        ...(expiry ? { expiresInDays: Number(expiry) } : {}),
      });
      setPassword(''); // never keep the password longer than the request
      if (!r.ok) {
        setFormError(String(r.json.error || 'יצירת הטוקן נכשלה'));
        return;
      }
      setResult({
        token: String(r.json.token || ''),
        serverUrl: String(r.json.serverUrl || data.serverUrl),
      });
    } catch {
      setFormError('שגיאת רשת, נסה שוב');
    } finally {
      setCreating(false);
    }
  };

  const canSubmit = name.trim().length > 0 && password.length > 0 && ack && promptCopied && promptSent && !creating;

  return (
    <div className="pro-card" style={{ padding: 18, borderRadius: 28 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 6 }}>
        <span style={{ fontSize: 14, fontWeight: 800, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Bot size={15} color="currentColor" />
          <span>חיבור סוכנים</span>
        </span>
        <span className="num-mono" style={{ fontSize: 11, color: 'var(--text-2)' }}>{activeCount}/5</span>
      </div>
      <p style={{ margin: '0 0 12px', fontSize: 12, color: 'var(--text-2)', lineHeight: 1.5 }}>
        אפשר לחבר סוכן AI (כמו Claude) שירשום עבורך פעולות בלי להיכנס לאפליקציה. כל סוכן מקבל טוקן אישי עם הרשאות מוגבלות, ואפשר לנתק אותו בכל רגע.
      </p>

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, background: 'var(--bg-surface-2)', padding: '10px 12px', borderRadius: 20, marginBottom: 10 }}>
        <div>
          <div style={{ fontSize: 14, fontWeight: 700 }}>לאפשר לסוכנים לפעול בשמי</div>
          <div style={{ fontSize: 12, color: 'var(--text-2)' }}>כיבוי מנתק את כל הסוכנים מיד, בלי למחוק אותם</div>
        </div>
        <Switch
          checked={!data.accessDisabled}
          disabled={busy}
          color="orange"
          onChange={(e) => void act({ action: 'set-access', disabled: !e.currentTarget.checked })}
        />
      </div>

      {shown.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--text-2)', padding: '6px 2px 12px' }}>אין סוכנים מחוברים.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 12 }}>
          {shown.map((t) => (
            <div key={t.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, background: 'var(--bg-surface-2)', padding: '10px 12px', borderRadius: 20, opacity: t.active && !data.accessDisabled ? 1 : 0.6 }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 700, overflowWrap: 'anywhere' }}>{t.name}</div>
                <div style={{ fontSize: 12, color: 'var(--text-2)' }}>
                  {PRESET_LABELS[t.preset] || t.preset} · נוצר {fmtDate(t.createdAt)}
                  {t.lastUsedAt ? ` · שימוש אחרון ${fmtDateTime(t.lastUsedAt)}` : ' · טרם נעשה בו שימוש'}
                </div>
                {!t.active && <div style={{ fontSize: 12, color: 'var(--danger, #e5484d)' }}>פג תוקף {fmtDate(t.expiresAt)}</div>}
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void act({ action: 'revoke', id: t.id }, `לנתק את "${t.name}"? הסוכן יפסיק לעבוד מיד.`)}
                className="btn-surface"
                aria-label={`נתק את ${t.name}`}
                style={{ height: 40, padding: '0 12px', display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer', fontFamily: 'inherit' }}
              >
                <Trash2 size={14} /> נתק
              </button>
            </div>
          ))}
        </div>
      )}

      {error && <div role="alert" style={{ fontSize: 13, color: 'var(--danger, #e5484d)', marginBottom: 10 }}>{error}</div>}

      <div ref={guideRef} style={{ background: 'var(--bg-surface-2)', padding: '10px 12px', borderRadius: 20, marginBottom: 12, display: 'flex', flexDirection: 'column', gap: 8, border: guideNoticeVersion ? '1px solid var(--accent)' : '1px solid transparent' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <div style={{ fontSize: 14, fontWeight: 700 }}>הוראות חיבור לסוכן</div>
          <LangToggle lang={lang} onChange={setLang} />
        </div>
        {guideNoticeVersion ? (
          <div style={{ fontSize: 13, lineHeight: 1.5 }}>
            <b>{AGENT_GUIDE_TITLE}</b>
            <div>{AGENT_GUIDE_BODY}{activeCount > 1 ? ' שלח אותו לכל אחד מהסוכנים.' : ''} אין צורך בטוקן חדש.</div>
          </div>
        ) : guideJustCopied ? (
          <div role="status" style={{ fontSize: 13, lineHeight: 1.5 }}>ההעתקה הצליחה. עכשיו הדבק בשיחה עם הסוכן.</div>
        ) : offerUpdate ? (
          <div style={{ fontSize: 13, lineHeight: 1.5 }}>העדכון האחרון לסוכן מחובר ({fmtDate(AGENT_GUIDE_UPDATED_AT)}): רק מה שהתחדש.</div>
        ) : null}
        {offerUpdate && (
          <div><CopyButton text={AGENT_GUIDE_UPDATE[lang]} label="העתק עדכון לסוכן" onCopied={guideCopied} /></div>
        )}
        <div style={{ fontSize: 12, color: 'var(--text-2)', lineHeight: 1.5 }}>
          {offerUpdate ? 'ההוראות המלאות, לסוכן חדש או לשיחה חדשה שלא מכירה את SPOT: ' : ''}אפשר להעתיק בכל זמן ולשלוח לסוכן. ההוראות לא כוללות טוקן. את הטוקן עצמו אי אפשר להעתיק אחרי יצירתו (הוא נשמר רק כהצפנה חד-כיוונית); אם אבד, נתק את הסוכן וצור טוקן חדש.
        </div>
        {/* The prompt must describe what the connected agents can really do (it used to always say "water only"). */}
        <div style={{ fontSize: 12, color: 'var(--text-2)' }}>ההוראות מתאימות להרשאה: {PRESET_LABELS[cardPreset]}</div>
        <div><CopyButton text={buildAgentConnectionPrompt(data.serverUrl, lang, cardPreset)} label={offerUpdate ? 'העתק הוראות מלאות' : 'העתק הוראות לסוכן'} onCopied={guideCopied} /></div>
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button
          type="button"
          className="btn-volt"
          disabled={busy || activeCount >= 5}
          onClick={() => setSheetOpen(true)}
          style={{ height: 44, padding: '0 16px', fontSize: 14, display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontFamily: 'inherit' }}
        >
          <Plug size={15} /> חבר סוכן חדש
        </button>
        {shown.length > 0 && (
          <button
            type="button"
            className="btn-surface"
            disabled={busy}
            onClick={() => void act({ action: 'revoke-all' }, 'לנתק את כל הסוכנים? כולם יפסיקו לעבוד מיד.')}
            style={{ height: 44, padding: '0 16px', fontSize: 14, cursor: 'pointer', fontFamily: 'inherit' }}
          >
            נתק את כל הסוכנים
          </button>
        )}
      </div>

      <Sheet opened={sheetOpen} onClose={requestClose} title={result ? 'הסוכן מוכן לחיבור' : 'חיבור סוכן חדש'} subtitle={result ? 'הטוקן מוצג פעם אחת בלבד' : 'הסוכן יקבל טוקן אישי עם הרשאות מוגבלות'} size="auto">
        {!result ? (
          <>
            <div role="radiogroup" aria-label="הרשאות הסוכן" style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13 }}>
              <b>הרשאות הסוכן</b>
              {PRESET_OPTIONS.map((o) => (
                <label key={o.id} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, lineHeight: 1.5, background: 'var(--bg-surface-2)', borderRadius: 16, padding: '10px 12px', border: preset === o.id ? '2px solid var(--accent, #7c5cff)' : '1px solid var(--border-subtle)', cursor: 'pointer' }}>
                  <input
                    type="radio"
                    name="agent-preset"
                    checked={preset === o.id}
                    onChange={() => {
                      setPreset(o.id);
                      // the prompt text depends on the permissions: it must be copied and sent again
                      setPromptCopied(false);
                      setPromptSent(false);
                    }}
                    style={{ marginTop: 4 }}
                  />
                  <span><b>{o.title}</b><br /><span style={{ fontSize: 12, color: 'var(--text-2)' }}>{o.desc}</span></span>
                </label>
              ))}
              {preset !== 'water_only' && (
                <div style={{ fontSize: 12, color: 'var(--text-2)', lineHeight: 1.5 }}>
                  שים לב: הסוכן יקרא נתונים אישיים שלך (תזונה, משקל, שינה) ויעביר אותם לספק ה-AI שלו, לפי תנאי השימוש של אותו סוכן.
                </div>
              )}
            </div>

            <div style={{ fontSize: 13, background: 'var(--bg-surface-2)', padding: '10px 12px', borderRadius: 16, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <b>שלב 1: העתק את ההוראות ושלח אותן לסוכן</b>
                <LangToggle lang={lang} onChange={setLang} />
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-2)', lineHeight: 1.5 }}>
                הסוכן ידריך אותך איך ליצור את הטוקן כאן ואיפה להדביק אותו אצלו (בכספת או בשדה הסודות של החיבור, לא בצ׳אט). ההוראות לא כוללות טוקן.
              </div>
              <textarea readOnly value={buildAgentConnectionPrompt(data.serverUrl, lang, preset)} rows={6} style={{ ...inputStyle, height: 'auto', padding: 12, direction: lang === 'he' ? 'rtl' : 'ltr', textAlign: lang === 'he' ? 'right' : 'left', resize: 'none' }} onFocus={(e) => e.currentTarget.select()} />
              <div><CopyButton text={buildAgentConnectionPrompt(data.serverUrl, lang, preset)} label="העתק הוראות לסוכן" onPressed={() => setPromptCopied(true)} /></div>
              {promptCopied && (
                <div style={{ fontSize: 12, color: 'var(--text-2)' }}>אם ההעתקה לא עבדה בדפדפן, סמן את הטקסט למעלה והעתק ידנית.</div>
              )}
              <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, lineHeight: 1.5, opacity: promptCopied ? 1 : 0.5 }}>
                <input type="checkbox" checked={promptSent} disabled={!promptCopied} onChange={(e) => setPromptSent(e.target.checked)} style={{ marginTop: 4 }} />
                <span>העתקתי את ההוראות ושלחתי אותן כבר לסוכן ה-AI שלי.</span>
              </label>
            </div>

            <div style={{ fontSize: 13 }}><b>שלב 2: יצירת הטוקן</b>{!(promptCopied && promptSent) && <span style={{ color: 'var(--text-2)' }}> (יפתח אחרי שתעתיק ותאשר שלחת את ההוראות)</span>}</div>
            <fieldset disabled={!(promptCopied && promptSent)} style={{ border: 0, margin: 0, padding: 0, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 12, opacity: promptCopied && promptSent ? 1 : 0.5 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
              שם הסוכן
              <input style={inputStyle} value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="למשל: Claude" autoComplete="off" />
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
              תוקף
              <select style={inputStyle} value={expiry} onChange={(e) => setExpiry(e.target.value)}>
                {EXPIRY_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </label>

            <label style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 13 }}>
              הסיסמה שלך (לאישור)
              <input style={inputStyle} type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
            </label>

            <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 13, lineHeight: 1.5, background: 'var(--bg-surface-2)', padding: '10px 12px', borderRadius: 16 }}>
              <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} style={{ marginTop: 4 }} />
              <span>
                <ShieldAlert size={14} style={{ verticalAlign: -2, marginInlineEnd: 4 }} />
                אני מבין/ה שאסור להדביק את הטוקן בשום צ׳אט (Claude, ChatGPT, Instinct או כל סוכן אחר). אזין אותו רק בהגדרות החיבור של הסוכן.
              </span>
            </label>

            {formError && <div role="alert" style={{ fontSize: 13, color: 'var(--danger, #e5484d)' }}>{formError}</div>}

            <button type="button" className="btn-volt" disabled={!canSubmit} onClick={() => void submit()} style={{ height: 48, fontSize: 15, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, cursor: 'pointer', fontFamily: 'inherit' }}>
              {creating ? <Loader2 size={16} className="spot-spinner" /> : <Plug size={16} />} צור טוקן
            </button>
            </fieldset>
          </>
        ) : (
          <>
            <div style={{ fontSize: 13, lineHeight: 1.6 }}>
              <b>כתובת השרת</b>
              <input style={{ ...inputStyle, direction: 'ltr', textAlign: 'left', marginTop: 4 }} readOnly value={result.serverUrl} onFocus={(e) => e.currentTarget.select()} />
            </div>
            <div style={{ fontSize: 13, lineHeight: 1.6 }}>
              <b>הטוקן (פעם אחת בלבד)</b>
              <input style={{ ...inputStyle, direction: 'ltr', textAlign: 'left', marginTop: 4, fontFamily: 'monospace' }} readOnly value={result.token} onFocus={(e) => e.currentTarget.select()} autoComplete="off" />
              <div style={{ marginTop: 8 }}>
                <CopyButton text={result.token} label="העתק טוקן" confirmText={TOKEN_COPY_CONFIRM} onCopied={() => setCopied(true)} />
              </div>
            </div>
            <div style={{ fontSize: 13, background: 'var(--bg-surface-2)', padding: '10px 12px', borderRadius: 16, lineHeight: 1.6 }}>
              <b>איך מחברים:</b>
              <ol style={{ margin: '6px 0 0', paddingInlineStart: 20 }}>
                <li>בסוכן שלך פתח את הגדרות החיבורים (Connectors / MCP).</li>
                <li>הוסף חיבור מותאם אישית עם כתובת השרת למעלה.</li>
                <li>הדבק את הטוקן בשדה הסוד / Authorization בהגדרות, <b>לא בצ׳אט</b>.</li>
              </ol>
            </div>
            <button type="button" className="btn-volt" onClick={requestClose} style={{ height: 48, fontSize: 15, cursor: 'pointer', fontFamily: 'inherit' }}>
              סיימתי
            </button>
          </>
        )}
      </Sheet>
    </div>
  );
}
