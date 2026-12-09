'use client';

import { useEffect } from 'react';
import { AuthRejectionCode } from '@/types/nutrition';

export const CLIENT_WEB_BUILD_ID = (
  process.env.NEXT_PUBLIC_WEB_BUILD_ID || ''
).trim();

// sessionStorage lives as long as this tab / app WebView is open and survives the reload itself,
// so it remembers which server build this opening already auto-refreshed for.
const REFRESH_GUARD_STORAGE_KEY = 'spot_web_refresh_guard_v2';

const activeEditingKeys = new Set<string>();
const editingListeners = new Set<() => void>();
let hardRefreshStarted = false;

function notifyEditingListeners() {
  for (const listener of Array.from(editingListeners)) {
    try {
      listener();
    } catch {
      // ignore
    }
  }
}

export function setSpotEditingBusy(key: string, busy: boolean): void {
  const had = activeEditingKeys.has(key);
  if (busy && !had) {
    activeEditingKeys.add(key);
    notifyEditingListeners();
  } else if (!busy && had) {
    activeEditingKeys.delete(key);
    notifyEditingListeners();
  }
}

export function isSpotEditingBusy(): boolean {
  if (activeEditingKeys.size > 0) return true;
  if (typeof document !== 'undefined') {
    const el = document.activeElement;
    if (
      el &&
      (el.tagName === 'TEXTAREA' ||
        (el.tagName === 'INPUT' &&
          !['button', 'submit', 'checkbox', 'radio'].includes(
            (el as HTMLInputElement).type
          )))
    ) {
      return true;
    }
  }
  return false;
}

export function subscribeSpotEditingBusy(cb: () => void): () => void {
  editingListeners.add(cb);
  return () => {
    editingListeners.delete(cb);
  };
}

export function useSpotUnsavedEditing(key: string, active: boolean): void {
  useEffect(() => {
    setSpotEditingBusy(key, active);
    return () => {
      setSpotEditingBusy(key, false);
    };
  }, [key, active]);
}

export function isWebVersionMismatch(serverBuildId?: string | null): boolean {
  if (process.env.NODE_ENV !== 'production') return false;
  if (!CLIENT_WEB_BUILD_ID || !serverBuildId) return false;
  const cleanServer = serverBuildId.trim();
  if (!cleanServer || cleanServer === 'dev') return false;
  return cleanServer !== CLIENT_WEB_BUILD_ID;
}

/**
 * At most ONE automatic refresh per server build per app opening. If the page still runs another
 * build after that refresh (a stale cache, two deployments answering), refreshing again would loop
 * forever, so from then on the user gets the update banner and refreshes by hand.
 * When sessionStorage cannot be read or written there is no way to remember the refresh across
 * the reload, so no automatic refresh at all.
 */
export function canAutoHardRefresh(serverBuildId: string): boolean {
  if (!isWebVersionMismatch(serverBuildId)) return false;
  if (typeof window === 'undefined') return false;
  return !autoRefreshAlreadyUsed(serverBuildId.trim());
}

function autoRefreshAlreadyUsed(serverBuildId: string): boolean {
  try {
    const raw = window.sessionStorage.getItem(REFRESH_GUARD_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { buildIds?: unknown };
    return Array.isArray(parsed.buildIds) && parsed.buildIds.includes(serverBuildId);
  } catch {
    return true;
  }
}

function rememberAutoRefresh(serverBuildId: string): boolean {
  try {
    const raw = window.sessionStorage.getItem(REFRESH_GUARD_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as { buildIds?: unknown }) : {};
    const prev = Array.isArray(parsed.buildIds)
      ? parsed.buildIds.filter((x): x is string => typeof x === 'string')
      : [];
    const buildIds = [...prev.filter((x) => x !== serverBuildId), serverBuildId].slice(-10);
    window.sessionStorage.setItem(REFRESH_GUARD_STORAGE_KEY, JSON.stringify({ buildIds }));
    return autoRefreshAlreadyUsed(serverBuildId);
  } catch {
    return false;
  }
}

const reportedBlockedBuilds = new Set<string>();

/** Telemetry: one event per refresh and one per build whose automatic refresh was refused. */
async function reportVersionRefresh(
  name: 'web_version_refresh' | 'web_version_refresh_blocked',
  serverBuildId: string,
  details: Record<string, unknown>
): Promise<void> {
  try {
    // Dynamic import: clientTracker imports this module, a static import would be circular.
    const t = await import('@/lib/telemetry/clientTracker');
    t.trackClientEvent('performance', name, {
      details: { clientBuildId: CLIENT_WEB_BUILD_ID, serverBuildId, ...details },
    });
    t.flushClientTelemetry(name === 'web_version_refresh');
  } catch {
    // telemetry never blocks the refresh
  }
}

/** Called when a newer build is seen but this opening already used its automatic refresh. */
export function reportAutoRefreshBlocked(serverBuildId: string): void {
  if (typeof window === 'undefined' || reportedBlockedBuilds.has(serverBuildId)) return;
  reportedBlockedBuilds.add(serverBuildId);
  void reportVersionRefresh('web_version_refresh_blocked', serverBuildId, {});
}

export async function performHardRefresh(
  serverBuildId: string,
  options?: { force?: boolean }
): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  if (hardRefreshStarted) return false;
  if (!options?.force && !canAutoHardRefresh(serverBuildId)) {
    return false;
  }

  if (!options?.force && !rememberAutoRefresh(serverBuildId.trim())) {
    // Could not record it, so the page could not tell after the reload that it already refreshed.
    return false;
  }
  hardRefreshStarted = true;
  await reportVersionRefresh('web_version_refresh', serverBuildId, {
    trigger: options?.force ? 'button' : 'auto',
  });

  // עדכון Service Worker וניקוי מטמוני Cache Storage לפני טעינה קשיחה
  try {
    if ('serviceWorker' in navigator && navigator.serviceWorker.getRegistrations) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.update().catch(() => {})));
    }
  } catch {
    // ignore
  }

  try {
    if ('caches' in window && typeof caches.keys === 'function') {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k).catch(() => false)));
    }
  } catch {
    // ignore
  }

  try {
    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set('_sv', (serverBuildId || `${Date.now()}`).slice(0, 12));
    window.location.replace(nextUrl.toString());
  } catch {
    window.location.reload();
  }
  return true;
}

export function cleanRefreshQueryParamOnMount(): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('_sv')) return;
    url.searchParams.delete('_sv');
    window.history.replaceState(
      {},
      '',
      `${url.pathname}${url.search}${url.hash}`
    );
  } catch {
    // ignore
  }
}

export interface AuthKickedEventDetail {
  code: AuthRejectionCode;
  message: string;
}

const AUTH_KICKED_EVENT = 'spot-auth-kicked';

export function dispatchAuthKicked(detail: AuthKickedEventDetail): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<AuthKickedEventDetail>(AUTH_KICKED_EVENT, { detail }));
}

export function subscribeAuthKicked(
  handler: (detail: AuthKickedEventDetail) => void
): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (ev: Event) => {
    const ce = ev as CustomEvent<AuthKickedEventDetail>;
    if (ce.detail) handler(ce.detail);
  };
  window.addEventListener(AUTH_KICKED_EVENT, listener);
  return () => {
    window.removeEventListener(AUTH_KICKED_EVENT, listener);
  };
}

export async function handlePossibleAuthRejection(
  res: Response
): Promise<boolean> {
  if (res.status !== 401 && res.status !== 403) return false;
  try {
    const cloned = (await res.clone().json()) as {
      code?: AuthRejectionCode;
      error?: string;
    };
    if (
      cloned?.code === 'SESSION_REVOKED' ||
      cloned?.code === 'ACCOUNT_BLOCKED'
    ) {
      dispatchAuthKicked({
        code: cloned.code,
        message:
          cloned.error || 'נותקת מהמערכת או שחשבונך הושהה. אנא התחבר מחדש.',
      });
      return true;
    }
  } catch {
    // ignore non-JSON
  }
  return false;
}
