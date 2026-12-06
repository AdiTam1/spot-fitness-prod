/**
 * Haptic feedback with one entry point.
 * - Native app (Capacitor): @capacitor/haptics. If the installed APK predates the plugin the call
 *   is rejected and silently ignored, so the web bundle can ship before the next APK build.
 * - Android browsers / PWA: navigator.vibrate with short patterns.
 * - iOS (Safari / home-screen PWA): there is no Vibration API. Safari 18 plays a haptic when an
 *   <input type="checkbox" switch> is toggled, including by a script-triggered label.click(), so a
 *   single hidden switch is toggled on user gestures. This is undocumented, unstandardised behaviour:
 *   it is a best-effort enhancement that silently does nothing where WebKit does not support or
 *   later removes it. Patterns are approximated with 1-3 taps; intensity cannot be controlled.
 * Users can opt out with localStorage 'spot_haptics' = '0'.
 */
export type HapticKind = 'selection' | 'light' | 'medium' | 'heavy' | 'success' | 'warning' | 'error';

const WEB_PATTERNS: Record<HapticKind, number | number[]> = {
  selection: 6,
  light: 10,
  medium: 18,
  heavy: 30,
  success: [12, 40, 12],
  warning: [20, 50, 20],
  error: [30, 40, 30, 40, 30],
};

let nativeChecked = false;
let isNative = false;
type HapticsModule = typeof import('@capacitor/haptics');
let nativeModule: Promise<HapticsModule | null> | null = null;

function enabled(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem('spot_haptics') !== '0';
  } catch {
    return true;
  }
}

function detectNative(): boolean {
  if (nativeChecked) return isNative;
  nativeChecked = true;
  try {
    const cap = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor;
    isNative = Boolean(cap?.isNativePlatform?.());
  } catch {
    isNative = false;
  }
  return isNative;
}

async function nativeHaptic(kind: HapticKind): Promise<void> {
  nativeModule ??= import('@capacitor/haptics').catch(() => null);
  const mod = await nativeModule;
  if (!mod) return;
  const { Haptics, ImpactStyle, NotificationType } = mod;
  try {
    switch (kind) {
      case 'selection':
        await Haptics.selectionChanged();
        break;
      case 'light':
        await Haptics.impact({ style: ImpactStyle.Light });
        break;
      case 'medium':
        await Haptics.impact({ style: ImpactStyle.Medium });
        break;
      case 'heavy':
        await Haptics.impact({ style: ImpactStyle.Heavy });
        break;
      case 'success':
        await Haptics.notification({ type: NotificationType.Success });
        break;
      case 'warning':
        await Haptics.notification({ type: NotificationType.Warning });
        break;
      case 'error':
        await Haptics.notification({ type: NotificationType.Error });
        break;
    }
  } catch {
    // plugin missing from this APK build, or no vibrator: ignore
  }
}

// ---- iOS: hidden <input type="checkbox" switch> ----
// Taps (delay in ms from the call) per kind; each tap is one toggle of the switch.
const IOS_TAPS: Record<HapticKind, number[]> = {
  selection: [0],
  light: [0],
  medium: [0],
  heavy: [0, 45],
  success: [0, 80],
  warning: [0, 90],
  error: [0, 70, 140],
};
const IOS_MIN_GAP_MS = 35; // toggles closer than this are dropped (feels like one buzz and wastes work)
let iosLabel: HTMLLabelElement | null = null;
let iosLastTap = 0;

function isIos(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  // iPadOS 13+ reports as a Mac but has touch points.
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

function iosTap(): void {
  const now = Date.now();
  if (now - iosLastTap < IOS_MIN_GAP_MS) return;
  iosLastTap = now;
  try {
    if (!iosLabel || !iosLabel.isConnected) {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.setAttribute('switch', '');
      input.tabIndex = -1;
      input.setAttribute('aria-hidden', 'true');
      label.setAttribute('aria-hidden', 'true');
      // Out of layout and out of reach: never focusable, never hit-testable, no scroll or reflow.
      label.style.cssText =
        'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;overflow:hidden;';
      label.appendChild(input);
      document.body.appendChild(label);
      iosLabel = label;
    }
    iosLabel.click();
  } catch {
    // unsupported: no haptic
  }
}

function iosHaptic(kind: HapticKind): void {
  IOS_TAPS[kind].forEach((delay) => {
    if (delay === 0) iosTap();
    else window.setTimeout(iosTap, delay);
  });
}

export function haptic(kind: HapticKind = 'light'): void {
  if (!enabled()) return;
  if (detectNative()) {
    void nativeHaptic(kind);
    return;
  }
  if (isIos()) {
    iosHaptic(kind);
    return;
  }
  try {
    navigator.vibrate?.(WEB_PATTERNS[kind]);
  } catch {
    // unsupported
  }
}
