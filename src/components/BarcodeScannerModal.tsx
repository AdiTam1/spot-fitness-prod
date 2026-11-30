'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Modal, Stack, Text, Button, Group, Alert } from '@mantine/core';
import {
  AlertCircle,
  Barcode,
  Camera,
  Flashlight,
  FlashlightOff,
  Image as ImageIcon,
} from 'lucide-react';
import { isValidGtinChecksum, normalizeBarcodeInput } from '@/lib/barcode';
import { trackClientEvent } from '@/lib/telemetry/clientTracker';
import {
  buildLensOptions,
  classifyBackCameras,
  isFrontCameraLabel,
  pickActiveLens,
  type BackCamera,
  type LensOption,
} from '@/lib/cameraLenses';

/**
 * Decode-only barcode scanner. It never looks anything up: a valid scan is handed to the
 * parent (`onDetected`), which puts the code in the search bar so a barcode behaves like a search.
 */
interface BarcodeScannerModalProps {
  opened: boolean;
  onClose: () => void;
  onDetected: (code: string) => void;
}

const LENS_FACTOR_STORAGE_KEY = 'spot_barcode_lens_factor_v1';
const HINT_AFTER_MS = 3500;
// Lens telemetry (labels, zoom range) is sent once per page load: it is for learning which devices
// expose which lenses, not per-scan data.
let lensTelemetrySent = false;

function readSavedLensFactor(): number | null {
  try {
    const raw = window.localStorage.getItem(LENS_FACTOR_STORAGE_KEY);
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

function saveLensFactor(factor: number | null) {
  try {
    if (factor != null) window.localStorage.setItem(LENS_FACTOR_STORAGE_KEY, String(factor));
    else window.localStorage.removeItem(LENS_FACTOR_STORAGE_KEY);
  } catch {
    // private mode / blocked storage: the choice just is not remembered
  }
}

/** Only checksum-valid GTINs are accepted from the camera: a misread must never become a search. */
function acceptScanned(raw: string): string | null {
  const code = normalizeBarcodeInput(raw);
  if (!code) return null;
  return isValidGtinChecksum(code) ? code : null;
}

async function waitForElement(id: string, timeoutMs = 1500): Promise<HTMLElement | null> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const el = document.getElementById(id);
    if (el) return el;
    await new Promise((r) => requestAnimationFrame(() => r(null)));
  }
  return null;
}

export function BarcodeScannerModal({ opened, onClose, onDetected }: BarcodeScannerModalProps) {
  const [error, setError] = useState<string | null>(null);
  const [cameraActive, setCameraActive] = useState(false);
  const [loading, setLoading] = useState(false);
  const [showHint, setShowHint] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [lensOptions, setLensOptions] = useState<LensOption[]>([]);
  const [activeLensId, setActiveLensId] = useState<string | null>(null);

  const scannerRef = useRef<unknown>(null);
  const detectedRef = useRef(false);
  const startSeqRef = useRef(0);
  const startedAtRef = useRef(0);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const trackInfoRef = useRef<{ width?: number; height?: number; facingMode?: string }>({});
  const lensCountRef = useRef(0);
  const currentDeviceIdRef = useRef<string | null>(null);
  const zoomRangeRef = useRef<{ supported: boolean; min: number; max: number } | null>(null);
  const currentZoomRef = useRef<number | null>(null);
  const lensOptionsRef = useRef<LensOption[]>([]);
  const restoredLensRef = useRef(false);

  const clearHintTimer = () => {
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
    hintTimerRef.current = null;
  };

  const stopCamera = useCallback(async () => {
    clearHintTimer();
    startSeqRef.current += 1;
    const scanner = scannerRef.current as { stop?: () => Promise<void>; clear?: () => void } | null;
    scannerRef.current = null;
    if (scanner?.stop) {
      try {
        await scanner.stop();
        scanner.clear?.();
      } catch {
        // already stopped
      }
    }
    setCameraActive(false);
    setTorchOn(false);
    setTorchSupported(false);
    setShowHint(false);
    currentZoomRef.current = null;
  }, []);

  const handleDecoded = useCallback(
    async (raw: string, via: 'camera' | 'gallery') => {
      const code = acceptScanned(raw);
      if (!code || detectedRef.current) return false;
      detectedRef.current = true;
      trackClientEvent('performance', 'barcode_scan', {
        screen: 'barcode_scanner',
        details: {
          via,
          timeToDecodeMs: via === 'camera' ? Math.max(0, Date.now() - startedAtRef.current) : undefined,
          width: trackInfoRef.current.width,
          height: trackInfoRef.current.height,
          lensCount: lensCountRef.current,
        },
      });
      await stopCamera();
      try {
        navigator.vibrate?.(40);
      } catch {
        // vibration is optional
      }
      onDetected(code);
      return true;
    },
    [onDetected, stopCamera]
  );

  const startCamera = useCallback(
    async (preferredDeviceId: string | null, afterStartZoom?: number) => {
      const seq = ++startSeqRef.current;
      setError(null);
      setLoading(true);
      setCameraActive(true);
      detectedRef.current = false;
      try {
        const { Html5Qrcode, Html5QrcodeSupportedFormats } = await import('html5-qrcode');
        const el = await waitForElement('spot-barcode-reader');
        if (!el || seq !== startSeqRef.current) return;

        // Grocery products only: restricting the formats removes QR/2D work from every frame.
        const scanner = new Html5Qrcode('spot-barcode-reader', {
          verbose: false,
          formatsToSupport: [
            Html5QrcodeSupportedFormats.EAN_13,
            Html5QrcodeSupportedFormats.EAN_8,
            Html5QrcodeSupportedFormats.UPC_A,
            Html5QrcodeSupportedFormats.UPC_E,
          ],
          useBarCodeDetectorIfSupported: true,
        });
        scannerRef.current = scanner;

        const baseVideo: MediaTrackConstraints = {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30 },
          // Ignored (not an error) where focus control is unsupported, e.g. iOS Safari.
          advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
        };
        // When videoConstraints is given the library ignores the first argument; it still must be valid.
        const startWith = (video: MediaTrackConstraints) =>
          scanner.start(
            { facingMode: 'environment' },
            {
              fps: 15,
              // Wide, low box: a 1D code needs width, not height. The library crops frames to it.
              qrbox: (vw: number, vh: number) => ({
                width: Math.max(120, Math.floor(vw * 0.92)),
                height: Math.max(80, Math.floor(Math.min(vh, vw) * 0.45)),
              }),
              // Mirrored-QR retries are wasted work for 1D grocery codes.
              disableFlip: true,
              videoConstraints: video,
            },
            (decoded: string) => {
              void handleDecoded(decoded, 'camera');
            },
            () => {}
          );

        try {
          await startWith(
            preferredDeviceId
              ? { ...baseVideo, deviceId: { exact: preferredDeviceId } }
              : { ...baseVideo, facingMode: { ideal: 'environment' } }
          );
        } catch (firstErr) {
          if (!preferredDeviceId) throw firstErr;
          // A device that vanished (iOS device ids are not stable) must not break scanning.
          await startWith({ ...baseVideo, facingMode: { ideal: 'environment' } });
        }
        if (seq !== startSeqRef.current) {
          await stopCamera();
          return;
        }

        startedAtRef.current = Date.now();
        clearHintTimer();
        hintTimerRef.current = setTimeout(() => setShowHint(true), HINT_AFTER_MS);

        type RangeCap = {
          isSupported: () => boolean;
          min: () => number;
          max: () => number;
          apply: (v: number) => Promise<void>;
        };
        const s = scanner as unknown as {
          getRunningTrackSettings?: () => MediaTrackSettings;
          getRunningTrackCameraCapabilities?: () => {
            torchFeature: () => { isSupported: () => boolean };
            zoomFeature: () => RangeCap;
          };
        };
        let settings: MediaTrackSettings = {};
        try {
          settings = (s.getRunningTrackSettings?.() || {}) as MediaTrackSettings;
          trackInfoRef.current = {
            width: settings.width,
            height: settings.height,
            facingMode: settings.facingMode,
          };
        } catch {
          // diagnostics only
        }
        currentDeviceIdRef.current = settings.deviceId || preferredDeviceId || null;
        currentZoomRef.current = null;
        try {
          setTorchSupported(Boolean(s.getRunningTrackCameraCapabilities?.().torchFeature().isSupported()));
        } catch {
          setTorchSupported(false);
        }

        // Zoom range of the running device (Chrome on Android; iOS Safari normally does not expose it).
        let zoomRange: { supported: boolean; min: number; max: number } | null = null;
        try {
          const zf = s.getRunningTrackCameraCapabilities?.().zoomFeature();
          if (zf?.isSupported()) zoomRange = { supported: true, min: zf.min(), max: zf.max() };
        } catch {
          zoomRange = null;
        }
        zoomRangeRef.current = zoomRange;

        // Lens list: device labels are only filled after permission, so enumerate once the stream runs.
        let cams: BackCamera[] = [];
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          cams = devices
            .filter((d) => d.kind === 'videoinput' && d.deviceId && !isFrontCameraLabel(d.label))
            .map((d, i) => ({ id: d.deviceId, label: d.label || `מצלמה ${i + 1}` }));
        } catch {
          cams = [];
        }
        lensCountRef.current = cams.length;
        if (seq !== startSeqRef.current) return;

        const cls = classifyBackCameras(cams);
        const activeId = currentDeviceIdRef.current;
        const activeIsMain = !(
          (cls.ultra && cls.ultra.id === activeId) ||
          (cls.tele && cls.tele.cam.id === activeId)
        );
        const options = buildLensOptions({ zoom: zoomRange, cams, activeIsMain });
        lensOptionsRef.current = options;
        setLensOptions(options);

        if (!lensTelemetrySent) {
          lensTelemetrySent = true;
          trackClientEvent('ui_action', 'barcode_scanner_lenses', {
            screen: 'barcode_scanner',
            details: {
              labels: cams.map((c) => c.label.slice(0, 60)),
              zoomSupported: Boolean(zoomRange),
              zoomMin: zoomRange?.min,
              zoomMax: zoomRange?.max,
              options: options.map((o) => o.label),
            },
          });
        }

        let initial = pickActiveLens(options, { deviceId: activeId, zoom: currentZoomRef.current });
        if (afterStartZoom != null && zoomRange?.supported) {
          try {
            await s.getRunningTrackCameraCapabilities?.().zoomFeature().apply(afterStartZoom);
            currentZoomRef.current = afterStartZoom;
            initial = pickActiveLens(options, { deviceId: activeId, zoom: afterStartZoom });
          } catch {
            // zoom not applicable on this device: stay at 1x
          }
        }
        setActiveLensId(initial?.id ?? null);

        // Re-apply the lens the user picked last time, once per opening of the scanner.
        if (!restoredLensRef.current) {
          restoredLensRef.current = true;
          const savedFactor = readSavedLensFactor();
          const wanted =
            savedFactor != null && initial && Math.abs(initial.factor - savedFactor) > 0.01
              ? options.find((o) => !o.numbered && Math.abs(o.factor - savedFactor) < 0.01)
              : undefined;
          if (wanted) void selectLensRef.current?.(wanted);
        }
      } catch {
        if (seq !== startSeqRef.current) return;
        setCameraActive(false);
        setError('לא ניתן לגשת למצלמה בדפדפן זה. ניתן להעלות תמונה מהגלריה או להקליד את הברקוד בשורת החיפוש.');
      } finally {
        if (seq === startSeqRef.current) setLoading(false);
      }
    },
    [handleDecoded, stopCamera]
  );

  // Choose a lens: another device when the option needs one, otherwise a zoom value on the running track.
  const selectLens = useCallback(
    async (opt: LensOption) => {
      if (!opt.numbered) saveLensFactor(opt.factor);
      if (opt.deviceId && opt.deviceId !== currentDeviceIdRef.current) {
        setActiveLensId(opt.id);
        await stopCamera();
        await startCamera(opt.deviceId, opt.zoom);
        return;
      }
      // Same device: set the zoom the option stands for (1x resets an earlier zoom).
      const range = zoomRangeRef.current;
      const target = opt.zoom ?? 1;
      if (range?.supported && Math.abs((currentZoomRef.current ?? 1) - target) > 0.01) {
        const s = scannerRef.current as {
          getRunningTrackCameraCapabilities?: () => { zoomFeature: () => { apply: (v: number) => Promise<void> } };
        } | null;
        try {
          await s?.getRunningTrackCameraCapabilities?.().zoomFeature().apply(Math.min(range.max, Math.max(range.min, target)));
          currentZoomRef.current = target;
        } catch {
          return; // this device refused the zoom: keep the current lens highlighted
        }
      }
      setActiveLensId(opt.id);
    },
    [startCamera, stopCamera]
  );
  const selectLensRef = useRef<((opt: LensOption) => Promise<void>) | null>(null);
  selectLensRef.current = selectLens;

  const toggleTorch = useCallback(async () => {
    const s = scannerRef.current as {
      getRunningTrackCameraCapabilities?: () => {
        torchFeature: () => { apply: (v: boolean) => Promise<void> };
      };
    } | null;
    try {
      const next = !torchOn;
      await s?.getRunningTrackCameraCapabilities?.().torchFeature().apply(next);
      setTorchOn(next);
    } catch {
      setTorchSupported(false);
    }
  }, [torchOn]);

  const handleScanFromGalleryFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await stopCamera();
    setError(null);
    setLoading(true);
    try {
      let decoded: string | null = null;
      if (typeof window !== 'undefined' && 'BarcodeDetector' in window) {
        try {
          const BarcodeDetectorCtor = (window as unknown as {
            BarcodeDetector: new (opts?: { formats?: string[] }) => {
              detect: (img: ImageBitmapSource) => Promise<Array<{ rawValue?: string }>>;
            };
          }).BarcodeDetector;
          const detector = new BarcodeDetectorCtor({
            formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e'],
          });
          const bitmap = await createImageBitmap(file);
          try {
            const hits = await detector.detect(bitmap);
            decoded = hits.find((h) => Boolean(h.rawValue?.trim()))?.rawValue?.trim() || null;
          } finally {
            bitmap.close?.();
          }
        } catch {
          // fall back to html5-qrcode
        }
      }
      if (!decoded) {
        const { Html5Qrcode } = await import('html5-qrcode');
        const fileScanner = new Html5Qrcode('spot-barcode-file-reader', false);
        try {
          decoded = (await fileScanner.scanFile(file, false))?.trim() || null;
        } finally {
          try {
            fileScanner.clear();
          } catch {
            // ignore cleanup error
          }
        }
      }
      detectedRef.current = false;
      if (!decoded || !(await handleDecoded(decoded, 'gallery'))) {
        setError('לא זוהה ברקוד תקין בתמונה. נסה תמונה ברורה יותר או הקלד את המספר בשורת החיפוש.');
      }
    } catch {
      setError('לא הצלחנו לפענח ברקוד מהתמונה שנבחרה. נסה לצלם מקרוב או להקליד את המספר בשורת החיפוש.');
    } finally {
      setLoading(false);
    }
  };

  // Open => start the camera right away (the user already tapped "scan"); close => release it.
  useEffect(() => {
    if (opened) {
      setLensOptions([]);
      setActiveLensId(null);
      restoredLensRef.current = false;
      void startCamera(null);
    } else {
      void stopCamera();
      setError(null);
    }
    return () => {
      void stopCamera();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened]);

  return (
    <Modal
      opened={opened}
      onClose={() => {
        void stopCamera();
        onClose();
      }}
      zIndex={250}
      overlayProps={{ backgroundOpacity: 0.82, blur: 6 }}
      title={
        <Group gap="xs">
          <Barcode size={20} color="currentColor" />
          <Text fw={700}>סריקת ברקוד מוצר</Text>
        </Group>
      }
      centered
      radius="lg"
      size="md"
    >
      <Stack gap="md">
        <div
          style={{
            position: 'relative',
            borderRadius: 24,
            background: 'radial-gradient(circle at 50% 45%, #2b2b2b, #0b0b0b 75%)',
            overflow: 'hidden',
            minHeight: 210,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 12,
            padding: 20,
            textAlign: 'center',
          }}
        >
          {!cameraActive ? (
            <>
              <Camera size={30} color="#fff" style={{ opacity: 0.45 }} />
              <Text size="sm" style={{ color: 'rgba(255,255,255,.8)' }}>
                כוון את מצלמת הטלפון לברקוד שעל האריזה. התוצאה תופיע כחיפוש.
              </Text>
              <Group gap="xs" justify="center" wrap="wrap">
                <Button
                  className="btn-volt"
                  radius="xl"
                  size="md"
                  leftSection={<Camera size={16} />}
                  onClick={() => void startCamera(null)}
                  disabled={loading}
                  style={{ minHeight: 44 }}
                >
                  הפעל מצלמה
                </Button>
                <label
                  style={{
                    minHeight: 44,
                    padding: '0 16px',
                    borderRadius: 999,
                    background: 'rgba(255, 255, 255, 0.14)',
                    border: '1px solid rgba(255, 255, 255, 0.24)',
                    color: '#ffffff',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 8,
                    fontSize: 14,
                    fontWeight: 600,
                    cursor: loading ? 'not-allowed' : 'pointer',
                    opacity: loading ? 0.6 : 1,
                  }}
                >
                  <ImageIcon size={16} />
                  <span>העלה תמונה מהגלריה</span>
                  <input
                    type="file"
                    accept="image/*"
                    disabled={loading}
                    onChange={handleScanFromGalleryFile}
                    style={{ display: 'none' }}
                  />
                </label>
              </Group>
            </>
          ) : (
            <Stack gap="xs" style={{ width: '100%' }}>
              <div
                id="spot-barcode-reader"
                style={{ width: '100%', minHeight: 200, borderRadius: 16, overflow: 'hidden' }}
              />
              {showHint && (
                <Text size="xs" style={{ color: 'rgba(255,255,255,.85)' }} role="status">
                  לא מזהה? התקרב או התרחק קצת, הוסף אור, והחזק את הברקוד ישר בתוך המסגרת.
                </Text>
              )}
              <Group gap="xs" justify="center" wrap="wrap">
                {lensOptions.length > 1 && (
                  <div
                    role="group"
                    aria-label="בחירת עדשה"
                    dir="ltr" // factors read left-to-right (0.5 → 1 → 2) like the phone's own camera app
                    style={{
                      display: 'inline-flex',
                      gap: 4,
                      padding: 3,
                      borderRadius: 999,
                      background: 'rgba(255,255,255,0.14)',
                    }}
                  >
                    {lensOptions.map((o) => {
                      const active = o.id === activeLensId;
                      return (
                        <button
                          key={o.id}
                          type="button"
                          aria-pressed={active}
                          onClick={() => void selectLens(o)}
                          style={{
                            minWidth: 44,
                            minHeight: 38,
                            padding: '0 12px',
                            borderRadius: 999,
                            border: 'none',
                            cursor: 'pointer',
                            fontSize: 14,
                            fontWeight: 700,
                            fontFamily: 'inherit',
                            background: active ? '#ffffff' : 'transparent',
                            color: active ? '#0b0b0b' : '#ffffff',
                          }}
                        >
                          {o.label}
                        </button>
                      );
                    })}
                  </div>
                )}
                {torchSupported && (
                  <Button
                    variant="light"
                    color="gray"
                    size="sm"
                    leftSection={torchOn ? <FlashlightOff size={14} /> : <Flashlight size={14} />}
                    onClick={() => void toggleTorch()}
                    style={{ minHeight: 44 }}
                  >
                    {torchOn ? 'כבה פנס' : 'הדלק פנס'}
                  </Button>
                )}
                <Button
                  variant="subtle"
                  color="gray"
                  size="sm"
                  onClick={() => void stopCamera()}
                  style={{ minHeight: 44 }}
                >
                  סגור מצלמה
                </Button>
              </Group>
            </Stack>
          )}
        </div>
        <div id="spot-barcode-file-reader" style={{ display: 'none' }} aria-hidden />

        <Text size="xs" c="dimmed">
          אפשר גם להקליד או להדביק מספר ברקוד ישירות בשורת החיפוש.
        </Text>

        {error && (
          <Alert color="red" radius="md" icon={<AlertCircle size={16} />}>
            {error}
          </Alert>
        )}
      </Stack>
    </Modal>
  );
}
