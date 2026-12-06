/**
 * Haptic feedback with one entry point.
 * - Native app (Capacitor): @capacitor/haptics. If the installed APK predates the plugin the call
 *   is rejected and silently ignored, so the web bundle can ship before the next APK build.
 * - Android browsers / PWA: navigator.vibrate with short patterns.
 * - iOS PWA: not supported by the platform (no Vibration API), so this is a no-op there.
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

export function haptic(kind: HapticKind = 'light'): void {
  if (!enabled()) return;
  if (detectNative()) {
    void nativeHaptic(kind);
    return;
  }
  try {
    navigator.vibrate?.(WEB_PATTERNS[kind]);
  } catch {
    // unsupported
  }
}
