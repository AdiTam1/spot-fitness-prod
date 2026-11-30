/**
 * Lens options for the barcode scanner ("0.5x / 1x / 2x" toggle).
 *
 * The web platform has no standard "give me the ultra-wide lens" call, so this combines two signals
 * and only offers what the current device really exposes:
 *  1. separate back-facing video devices, classified by their (localized) labels;
 *  2. the track's `zoom` capability (Chrome on Android; not exposed by iOS Safari as far as we know).
 * Pure functions, no browser APIs, so they are unit-tested.
 */

export type BackCamera = { id: string; label: string };

export type LensOption = {
  /** Stable key for React and for "which one is active". */
  id: string;
  /** Text on the button: "0.5×", "1×", "2×" ... or "עדשה 2" for unclassifiable lenses. */
  label: string;
  /** Zoom factor this option stands for (used for ordering and for persistence). */
  factor: number;
  /** Switching to this option opens this video device ... */
  deviceId?: string;
  /** ... and/or sets this zoom value on the running track. */
  zoom?: number;
  /** True for the "עדשה N" fallback (device could not be classified). */
  numbered?: boolean;
};

const FRONT_LABEL = /front|user|face|selfie|קדמי/i;
// Virtual multi-camera devices auto-switch lenses themselves; offering them next to the real lenses is confusing.
const VIRTUAL_LABEL = /dual|triple|quad|virtual|כפולה|משולשת/i;
const ULTRA_LABEL = /ultra[\s-]?wide|0[.,]5\s?x|רחב[הת]?\s*במיוחד/i;
const TELE_LABEL = /tele|periscope|zoom|טלפוטו|\b[2-9](?:[.,]\d)?\s?x\b/i;

const ZOOM_FACTORS = [0.5, 1, 2] as const;
const ZOOM_EPSILON = 0.03;

export function isFrontCameraLabel(label: string): boolean {
  return FRONT_LABEL.test(label || '');
}

export type ClassifiedCameras = {
  ultra?: BackCamera;
  main?: BackCamera;
  tele?: { cam: BackCamera; factor: number };
  /** Real (non-virtual) back cameras whose label says nothing about the lens. */
  unclassified: BackCamera[];
};

/** Splits back cameras into ultra-wide / main / tele by label. Virtual multi-cams are ignored. */
export function classifyBackCameras(cams: BackCamera[]): ClassifiedCameras {
  const out: ClassifiedCameras = { unclassified: [] };
  const plain: BackCamera[] = [];
  for (const cam of cams) {
    if (isFrontCameraLabel(cam.label) || VIRTUAL_LABEL.test(cam.label)) continue;
    if (ULTRA_LABEL.test(cam.label)) {
      out.ultra ??= cam;
    } else if (TELE_LABEL.test(cam.label)) {
      if (!out.tele) {
        const n = cam.label.match(/(\d(?:[.,]\d)?)\s?x/i);
        const factor = n ? Number(n[1].replace(',', '.')) : 2;
        out.tele = { cam, factor: Number.isFinite(factor) && factor >= 1.5 ? factor : 2 };
      }
    } else {
      plain.push(cam);
    }
  }
  // "Back Camera" is the main lens on iOS; otherwise take the first unlabeled one.
  const exactMain = plain.find((c) => /^(back|rear)\s+camera$|^מצלמה אחורית$/i.test(c.label.trim()));
  out.main = exactMain ?? plain[0];
  out.unclassified = plain.filter((c) => c !== out.main);
  return out;
}

export function formatFactor(factor: number): string {
  const text = Number.isInteger(factor) ? String(factor) : String(Math.round(factor * 10) / 10);
  return `${text}×`;
}

export type ZoomRange = { supported: boolean; min: number; max: number };

/**
 * Builds the toggle. `activeIsMain` is true when the running device is the main/unclassified lens:
 * only then do zoom-based options make sense (zooming the ultra-wide lens by "1x" is not the main lens).
 */
export function buildLensOptions(args: {
  zoom: ZoomRange | null;
  cams: BackCamera[];
  activeIsMain: boolean;
}): LensOption[] {
  const cls = classifyBackCameras(args.cams);
  const options: LensOption[] = [];

  if (cls.ultra) options.push({ id: 'dev-0.5', label: formatFactor(0.5), factor: 0.5, deviceId: cls.ultra.id });
  if (cls.main && (cls.ultra || cls.tele)) {
    options.push({ id: 'dev-1', label: formatFactor(1), factor: 1, deviceId: cls.main.id });
  }
  if (cls.tele) {
    options.push({
      id: `dev-${cls.tele.factor}`,
      label: formatFactor(cls.tele.factor),
      factor: cls.tele.factor,
      deviceId: cls.tele.cam.id,
    });
  }

  if (args.zoom?.supported && args.activeIsMain) {
    for (const f of ZOOM_FACTORS) {
      if (f < args.zoom.min - ZOOM_EPSILON || f > args.zoom.max + ZOOM_EPSILON) continue;
      if (options.some((o) => Math.abs(o.factor - f) < 0.01)) continue;
      options.push({ id: `zoom-${f}`, label: formatFactor(f), factor: f, zoom: f });
    }
  }

  if (options.length < 2) {
    // The device exposes several back cameras but nothing says which lens each is.
    const real = args.cams.filter((c) => !isFrontCameraLabel(c.label) && !VIRTUAL_LABEL.test(c.label));
    if (real.length >= 2) {
      return real.map((c, i) => ({
        id: `cam-${i + 1}`,
        label: `עדשה ${i + 1}`,
        factor: i + 1,
        deviceId: c.id,
        numbered: true,
      }));
    }
    return [];
  }
  return options.sort((a, b) => a.factor - b.factor);
}

/** Which option is active for the running device/zoom. */
export function pickActiveLens(
  options: LensOption[],
  state: { deviceId?: string | null; zoom?: number | null }
): LensOption | undefined {
  if (state.zoom != null) {
    const byZoom = options.find((o) => o.zoom != null && Math.abs(o.zoom - state.zoom!) < 0.01);
    if (byZoom) return byZoom;
  }
  const byDevice = options.find((o) => o.deviceId && o.deviceId === state.deviceId && o.zoom == null);
  if (byDevice) return byDevice;
  return options.find((o) => o.factor === 1) ?? options[0];
}
