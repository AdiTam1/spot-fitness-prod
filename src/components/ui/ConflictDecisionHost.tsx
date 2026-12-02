'use client';

import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle } from 'lucide-react';
import { isBackLocked, setBackLocked } from '@/lib/backGuard';
import {
  answerDecision,
  getDecisionSnapshot,
  getServerDecisionSnapshot,
  notifyVisibility,
  registerDecisionHost,
  subscribeDecisions,
  type DecisionChoice,
  type DecisionRequest,
} from '@/lib/decisionPrompt';

const OVERLAY_Z = 9990;

function copyFor(req: DecisionRequest) {
  const coach = req.editor === 'coach';
  const other = coach ? 'המאמן' : 'המתאמן';
  return {
    title: coach ? 'המאמן עדכן את הארוחה בזמן שערכת אותה' : 'המתאמן עדכן את הארוחה בזמן שערכת אותה',
    body: `בזמן שהשינוי שלך חיכה לשמירה, ${other} ${coach ? 'ערך את' : 'עדכן את'} הארוחה${
      req.mealLabel ? ` "${req.mealLabel}"` : ''
    }${coach ? ' (או הוסיף משוב)' : ''}. אי אפשר לשמור את שני השינויים יחד, ולכן צריך לבחור מה נשמר.`,
    keepTitle: 'שמור את השינוי שלי',
    keepDesc: `השינוי של ${other} יוחלף. הוא נשאר בהיסטוריית הארוחה וניתן להחזיר אותו.`,
    takeTitle: `טען את הגרסה של ${other}`,
    takeDesc: 'השינוי שלך לא יישמר.',
    note: 'אפשר גם לעזוב את האפליקציה: השינוי שלך שמור במכשיר, וההחלטה תתבקש שוב כשתחזור.',
  };
}

/**
 * The visual dialog. Presentational on purpose (the host wires it to the store): a dark scrim over the whole app,
 * no close button, no backdrop dismissal, Escape swallowed, focus kept inside. The only way out is one of the two answers.
 */
export function ConflictDecisionDialog({
  request,
  waiting,
  busy,
  onAnswer,
}: {
  request: DecisionRequest;
  waiting: number;
  busy: boolean;
  onAnswer: (choice: DecisionChoice) => void;
}) {
  const cardRef = useRef<HTMLDivElement>(null);
  const copy = copyFor(request);

  useEffect(() => {
    cardRef.current?.focus();
  }, [request.id]);

  const trapTab = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab') return;
    const focusables = Array.from(
      cardRef.current?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? []
    );
    if (focusables.length === 0) {
      e.preventDefault();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === cardRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const optionBase: React.CSSProperties = {
    width: '100%',
    minHeight: 64,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 3,
    padding: '12px 16px',
    borderRadius: 20,
    textAlign: 'start',
    cursor: busy ? 'default' : 'pointer',
    color: 'var(--text)',
    font: 'inherit',
    opacity: busy ? 0.6 : 1,
  };

  return (
    <div
      className="decision-overlay"
      // swallow every tap on the scrim: it must neither close anything nor reach the app underneath
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: OVERLAY_Z,
        background: 'rgba(0, 0, 0, 0.74)',
        WebkitBackdropFilter: 'blur(6px)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 'calc(16px + var(--sa-top, 0px)) 16px calc(16px + var(--sa-bottom, 0px))',
        overflowY: 'auto',
        overscrollBehavior: 'contain',
        touchAction: 'pan-y',
      }}
    >
      <div
        ref={cardRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="decision-title"
        aria-describedby="decision-body"
        tabIndex={-1}
        onKeyDown={trapTab}
        className="decision-card"
        style={{
          width: '100%',
          maxWidth: 420,
          margin: 'auto',
          background: 'var(--card)',
          color: 'var(--text)',
          border: '1px solid var(--line-2)',
          borderRadius: 'var(--radius-card-lg, 28px)',
          boxShadow: '0 28px 70px rgba(0, 0, 0, 0.55)',
          padding: 22,
          display: 'flex',
          flexDirection: 'column',
          gap: 14,
          outline: 'none',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <span
            aria-hidden
            style={{
              width: 48,
              height: 48,
              flexShrink: 0,
              borderRadius: 16,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'var(--accent-soft)',
              border: '1px solid rgba(214, 125, 9, 0.32)',
              color: 'var(--accent-orange-bright)',
            }}
          >
            <AlertTriangle size={24} strokeWidth={2.2} />
          </span>
          <h2 id="decision-title" style={{ margin: 0, fontSize: 19, fontWeight: 700, lineHeight: 1.3 }}>
            {copy.title}
          </h2>
        </div>

        <p id="decision-body" style={{ margin: 0, fontSize: 14.5, lineHeight: 1.6, color: 'var(--text-2)' }}>
          {copy.body}
        </p>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <button
            type="button"
            className="decision-option"
            disabled={busy}
            onClick={() => onAnswer('keep_mine')}
            style={{
              ...optionBase,
              background: 'var(--accent-soft)',
              border: '1.5px solid var(--accent)',
            }}
          >
            <span style={{ fontSize: 15.5, fontWeight: 700 }}>{copy.keepTitle}</span>
            <span style={{ fontSize: 12.5, lineHeight: 1.5, color: 'var(--text-2)' }}>{copy.keepDesc}</span>
          </button>
          <button
            type="button"
            className="decision-option"
            disabled={busy}
            onClick={() => onAnswer('take_theirs')}
            style={{
              ...optionBase,
              background: 'var(--fill-1)',
              border: '1px solid var(--line-2)',
            }}
          >
            <span style={{ fontSize: 15.5, fontWeight: 700 }}>{copy.takeTitle}</span>
            <span style={{ fontSize: 12.5, lineHeight: 1.5, color: 'var(--text-2)' }}>{copy.takeDesc}</span>
          </button>
        </div>

        <p style={{ margin: 0, fontSize: 12, lineHeight: 1.5, color: 'var(--text-3)' }}>{copy.note}</p>
        {waiting > 0 && (
          <p style={{ margin: 0, fontSize: 12, fontWeight: 700, color: 'var(--accent-orange-bright)' }}>
            {waiting === 1 ? 'עוד החלטה אחת ממתינה אחרי זו' : `עוד ${waiting} החלטות ממתינות אחרי זו`}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * Mount once at the app root. Shows the open question (if any) in a blocking overlay and keeps the rest of the
 * app unreachable while it is open: hardware back is locked, Escape is swallowed, background content is inert,
 * page scrolling is frozen. Visibility changes are fed to the store so a dialog nobody can see never decides anything.
 */
export function ConflictDecisionHost() {
  const snap = useSyncExternalStore(subscribeDecisions, getDecisionSnapshot, getServerDecisionSnapshot);
  const [busyId, setBusyId] = useState<number | null>(null);
  const portalRef = useRef<HTMLDivElement | null>(null);
  const [mounted, setMounted] = useState(false);
  const open = Boolean(snap.current);
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    setMounted(true);
    const unregister = registerDecisionHost();
    // Escape must not reach Mantine (it would close a drawer under the dialog) or anything else. Listeners on
    // `window` in the capture phase run in registration order, so this one is added at mount, long before any
    // drawer opens, and only acts while a question is on screen.
    const swallowEscape = (e: KeyboardEvent) => {
      if (openRef.current && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
      }
    };
    window.addEventListener('keydown', swallowEscape, true);
    const syncVisibility = () => notifyVisibility(document.visibilityState === 'visible');
    const onHide = () => notifyVisibility(false);
    syncVisibility();
    document.addEventListener('visibilitychange', syncVisibility);
    window.addEventListener('pageshow', syncVisibility);
    window.addEventListener('pagehide', onHide);
    return () => {
      window.removeEventListener('keydown', swallowEscape, true);
      document.removeEventListener('visibilitychange', syncVisibility);
      window.removeEventListener('pageshow', syncVisibility);
      window.removeEventListener('pagehide', onHide);
      unregister();
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const prevBackLocked = isBackLocked();
    setBackLocked(true); // Android hardware back does nothing while the question is open

    const prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';

    // Everything else in <body> becomes inert (no focus, no taps, hidden from screen readers)
    const inerted: HTMLElement[] = [];
    Array.from(document.body.children).forEach((el) => {
      if (el === portalRef.current || !(el instanceof HTMLElement) || el.hasAttribute('inert')) return;
      el.setAttribute('inert', '');
      inerted.push(el);
    });

    const previouslyFocused = document.activeElement as HTMLElement | null;
    return () => {
      inerted.forEach((el) => el.removeAttribute('inert'));
      document.documentElement.style.overflow = prevOverflow;
      setBackLocked(prevBackLocked);
      try {
        previouslyFocused?.focus?.();
      } catch {
        // element may be gone
      }
    };
  }, [open]);

  useEffect(() => {
    setBusyId(null);
  }, [snap.current?.id]);

  if (!mounted || typeof document === 'undefined') return null;
  return createPortal(
    <div ref={portalRef} data-decision-host="">
      {snap.current && (
        <ConflictDecisionDialog
          request={snap.current}
          waiting={snap.waiting}
          busy={busyId === snap.current.id}
          onAnswer={(choice) => {
            const id = snap.current?.id;
            if (id === undefined || busyId === id) return;
            setBusyId(id);
            answerDecision(id, choice);
          }}
        />
      )}
    </div>,
    document.body
  );
}
