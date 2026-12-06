'use client';

import { useEffect, useState } from 'react';
import { Capacitor } from '@capacitor/core';

/**
 * Detects whether the app is currently running inside a native Capacitor wrapper
 * (Android/iOS) or launched from the device Home Screen (standalone/fullscreen PWA).
 */
export function isNativeOrHomeScreenApp(): boolean {
  if (typeof window === 'undefined') return false;

  try {
    if (Capacitor?.isNativePlatform?.()) return true;
  } catch {
    // Ignore when Capacitor runtime is unavailable.
  }

  const winCap = (window as unknown as {
    Capacitor?: { isNativePlatform?: () => boolean };
  }).Capacitor;
  if (winCap?.isNativePlatform?.()) return true;

  const nav = window.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;

  if (
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    window.matchMedia?.('(display-mode: fullscreen)')?.matches ||
    window.matchMedia?.('(display-mode: minimal-ui)')?.matches
  ) {
    return true;
  }

  return false;
}

/**
 * SSR-safe hook returning true when running in a native or Home-Screen installed app shell.
 */
export function useIsNativeOrHomeScreenApp(): boolean {
  const [installed, setInstalled] = useState(false);

  useEffect(() => {
    const sync = () => setInstalled(isNativeOrHomeScreenApp());
    sync();

    const mqStandalone = window.matchMedia?.('(display-mode: standalone)');
    if (mqStandalone?.addEventListener) {
      mqStandalone.addEventListener('change', sync);
      return () => mqStandalone.removeEventListener('change', sync);
    }
    return undefined;
  }, []);

  return installed;
}
