'use client';

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { ConflictDecisionDialog } from './ConflictDecisionDialog';
import { acquireBackLock, isBlockedByGate, subscribeBackLock } from '@/lib/backGuard';
import {
  answerDecision,
  deferAllDecisions,
  getDecisionSnapshot,
  getServerDecisionSnapshot,
  notifyVisibility,
  registerDecisionHost,
  subscribeDecisions,
} from '@/lib/decisionPrompt';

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
  const previouslyFocusedRef = useRef<HTMLElement | null>(null);
  // The forced-update gate covers the whole app: a question open underneath it could never be answered
  const gateUp = useSyncExternalStore(subscribeBackLock, isBlockedByGate, () => false);

  useEffect(() => {
    if (gateUp) deferAllDecisions();
  }, [gateUp]);

  // captured BEFORE the dialog moves focus into itself (layout effects run before passive effects)
  useLayoutEffect(() => {
    if (open) previouslyFocusedRef.current = document.activeElement as HTMLElement | null;
  }, [open]);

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

    // Android WebView: backgrounding the app does not always change document.visibilityState
    let removeAppState: (() => void) | null = null;
    let disposed = false;
    void (async () => {
      try {
        const { Capacitor } = await import('@capacitor/core');
        if (!Capacitor.isNativePlatform()) return;
        const { App } = await import('@capacitor/app');
        const handle = await App.addListener('appStateChange', ({ isActive }) => notifyVisibility(isActive));
        if (disposed) void handle.remove();
        else removeAppState = () => void handle.remove();
      } catch {
        // not running inside Capacitor
      }
    })();

    return () => {
      disposed = true;
      removeAppState?.();
      window.removeEventListener('keydown', swallowEscape, true);
      document.removeEventListener('visibilitychange', syncVisibility);
      window.removeEventListener('pageshow', syncVisibility);
      window.removeEventListener('pagehide', onHide);
      unregister();
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const releaseBackLock = acquireBackLock(); // Android hardware back does nothing while the question is open

    const prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';

    // Everything else in <body> becomes inert (no focus, no taps, hidden from screen readers) - including
    // portals that appear while the dialog is open (e.g. a drawer opened by a push deep link).
    const inerted = new Set<HTMLElement>();
    const makeInert = (el: Node) => {
      if (el === portalRef.current || !(el instanceof HTMLElement) || el.hasAttribute('inert')) return;
      el.setAttribute('inert', '');
      inerted.add(el);
    };
    Array.from(document.body.children).forEach(makeInert);
    const observer = new MutationObserver((records) => {
      records.forEach((r) => r.addedNodes.forEach(makeInert));
    });
    observer.observe(document.body, { childList: true });

    return () => {
      observer.disconnect();
      inerted.forEach((el) => el.removeAttribute('inert'));
      document.documentElement.style.overflow = prevOverflow;
      releaseBackLock();
      try {
        previouslyFocusedRef.current?.focus?.();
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
