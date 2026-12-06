'use client';

import { useEffect } from 'react';
import { isBackLocked } from '@/lib/backGuard';
import { haptic, type HapticKind } from '@/lib/haptics';
import { closeTopDialog, getDialogOverlay, getTopDialog } from '@/lib/sheetDismiss';

const DRAG_ZONE_PX = 44; // top strip of a sheet (grabber + title row) that starts a drag
const DISMISS_DISTANCE = 110;
const DISMISS_VELOCITY = 0.55; // px / ms
const INTERACTIVE = 'button, a, input, textarea, select, label, [role="button"], [role="tab"], [role="slider"]';

function isPhone() {
  return typeof window !== 'undefined' && window.matchMedia('(max-width: 768px)').matches;
}

/**
 * Mounted once at the root. It adds, app-wide and without touching each screen:
 *  1. drag-down-to-dismiss on every bottom sheet (Mantine Drawer + Modal) via the grabber,
 *     with snap-back when released early (backdrop tap is Mantine's own behaviour);
 *  2. the Android hardware back button: closes the topmost sheet first, then falls back
 *     to history / exit;
 *  3. scrolling a focused input into view above the on-screen keyboard.
 */
export function InteractionLayer() {
  useEffect(() => {
    // ---------- 1. Sheet drag-to-dismiss ----------
    let active: {
      dialog: HTMLElement;
      overlay: HTMLElement | null;
      startY: number;
      lastY: number;
      lastT: number;
      velocity: number;
      pointerId: number;
      height: number;
      moved: boolean;
    } | null = null;

    const onDown = (e: PointerEvent) => {
      if (!isPhone() || (e.pointerType === 'mouse' && e.button !== 0)) return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      const dialog = target.closest<HTMLElement>('section[role="dialog"][aria-modal="true"]');
      if (!dialog || dialog !== getTopDialog()) return;
      if (dialog.hasAttribute('data-full-screen')) return;
      const rect = dialog.getBoundingClientRect();
      const inZone = e.clientY - rect.top <= DRAG_ZONE_PX || !!target.closest('.sheet-grabber');
      if (!inZone) return;
      if (target.closest(INTERACTIVE) && !target.closest('.sheet-grabber')) return;
      active = {
        dialog,
        overlay: getDialogOverlay(dialog),
        startY: e.clientY,
        lastY: e.clientY,
        lastT: e.timeStamp,
        velocity: 0,
        pointerId: e.pointerId,
        height: rect.height,
        moved: false,
      };
      dialog.style.transition = 'none';
    };

    const onMove = (e: PointerEvent) => {
      if (!active || e.pointerId !== active.pointerId) return;
      const dy = e.clientY - active.startY;
      const dt = Math.max(1, e.timeStamp - active.lastT);
      active.velocity = (e.clientY - active.lastY) / dt;
      active.lastY = e.clientY;
      active.lastT = e.timeStamp;
      if (!active.moved && Math.abs(dy) < 4) return;
      active.moved = true;
      // Rubber-band when pulled upwards, 1:1 downwards.
      const shown = dy >= 0 ? dy : dy / 6;
      active.dialog.style.translate = `0 ${shown}px`;
      if (active.overlay) {
        active.overlay.style.opacity = String(Math.max(0.25, 1 - Math.max(0, shown) / (active.height * 1.2)));
      }
      e.preventDefault();
    };

    const finish = (e: PointerEvent) => {
      if (!active || e.pointerId !== active.pointerId) return;
      const { dialog, overlay, startY, velocity, moved } = active;
      active = null;
      if (!moved) {
        dialog.style.transition = '';
        return;
      }
      const dy = e.clientY - startY;
      const reset = () => {
        dialog.style.transition = '';
        dialog.style.translate = '';
        dialog.removeAttribute('data-closing');
        if (overlay) overlay.style.opacity = '';
      };
      if (dy > DISMISS_DISTANCE || velocity > DISMISS_VELOCITY) {
        dialog.dataset.closing = 'true';
        dialog.style.transition = 'translate .22s cubic-bezier(.4,0,1,1)';
        dialog.style.translate = '0 110%';
        window.setTimeout(() => {
          closeTopDialogFor(dialog);
          // If the host refused to close (e.g. closeOnClickOutside=false), bring it back.
          window.setTimeout(() => {
            if (document.body.contains(dialog)) reset();
          }, 400);
        }, 180);
      } else {
        dialog.style.transition = 'translate .26s cubic-bezier(.2,.8,.2,1)';
        dialog.style.translate = '0 0';
        if (overlay) overlay.style.opacity = '';
        window.setTimeout(reset, 280);
      }
    };

    function closeTopDialogFor(dialog: HTMLElement) {
      // Always dismisses the dragged (topmost) dialog.
      dialog.removeAttribute('data-closing');
      closeTopDialog();
    }

    document.addEventListener('pointerdown', onDown, { passive: true });
    document.addEventListener('pointermove', onMove, { passive: false });
    document.addEventListener('pointerup', finish, { passive: true });
    document.addEventListener('pointercancel', finish, { passive: true });

    // ---------- 1b. Haptics on primary buttons (.btn-volt) and elements marked data-haptic="light|selection|..." ----------
    const onHapticDown = (e: PointerEvent) => {
      const el = (e.target as Element | null)?.closest?.<HTMLElement>('[data-haptic], .btn-volt');
      if (!el || (el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') return;
      // Primary (.btn-volt) actions get a firmer tick than small controls.
      haptic((el.dataset.haptic as HapticKind) || 'medium');
    };
    document.addEventListener('pointerdown', onHapticDown, { passive: true });

    // ---------- 2. Android back button ----------
    let removeNative: (() => void) | null = null;
    const handleBack = (canGoBack: boolean) => {
      if (isBackLocked()) return;
      if (closeTopDialog()) return;
      if (canGoBack) {
        window.history.back();
        return;
      }
      void import('@capacitor/app').then(({ App }) => App.exitApp()).catch(() => {});
    };
    const onSyntheticBack = () => handleBack(false);
    window.addEventListener('spot:android-back', onSyntheticBack);

    void (async () => {
      try {
        const { Capacitor } = await import('@capacitor/core');
        if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return;
        const { App } = await import('@capacitor/app');
        const handle = await App.addListener('backButton', ({ canGoBack }) => handleBack(canGoBack));
        removeNative = () => void handle.remove();
      } catch {
        // not running inside Capacitor
      }
    })();

    // ---------- 3. Keep focused inputs & bottom sheets above the keyboard ----------
    const rootEl = document.documentElement;
    const syncKeyboardViewport = () => {
      const vvCur = window.visualViewport;
      if (!vvCur || !isPhone()) {
        rootEl.removeAttribute('data-spot-kb-open');
        rootEl.style.removeProperty('--spot-vv-top');
        rootEl.style.removeProperty('--spot-vv-height');
        return;
      }
      const layoutH = window.innerHeight || rootEl.clientHeight;
      const h = Math.round(vvCur.height);
      const scale = vvCur.scale || 1;
      if (scale < 1.1 && h > 180 && h < layoutH - 80) {
        const offsetTop = Math.max(0, Math.round(vvCur.offsetTop));
        rootEl.setAttribute('data-spot-kb-open', '1');
        rootEl.style.setProperty('--spot-vv-top', `${offsetTop}px`);
        rootEl.style.setProperty('--spot-vv-height', `${h}px`);
      } else {
        rootEl.removeAttribute('data-spot-kb-open');
        rootEl.style.removeProperty('--spot-vv-top');
        rootEl.style.removeProperty('--spot-vv-height');
      }
    };
    const ensureFocusedInputVisible = (el: HTMLElement | null) => {
      if (!el || !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
      const v = window.visualViewport;
      const visibleH = v ? v.height : window.innerHeight;
      const rect = el.getBoundingClientRect();
      // Fixed-header inputs (e.g. search) are already above the keyboard; skipping
      // scrollIntoView prevents iOS Safari from panning the viewport behind fixed sheets.
      if (rect.top >= 8 && rect.bottom <= visibleH - 10) return;
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    };
    const onFocusIn = (e: FocusEvent) => {
      const el = e.target as HTMLElement | null;
      if (!el || !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
      syncKeyboardViewport();
      window.setTimeout(() => {
        syncKeyboardViewport();
        ensureFocusedInputVisible(el);
      }, 300);
    };
    document.addEventListener('focusin', onFocusIn);
    const vv = window.visualViewport;
    const onViewport = () => {
      syncKeyboardViewport();
      const el = document.activeElement as HTMLElement | null;
      window.requestAnimationFrame(() => ensureFocusedInputVisible(el));
    };
    syncKeyboardViewport();
    vv?.addEventListener('resize', onViewport);
    vv?.addEventListener('scroll', syncKeyboardViewport);
    window.addEventListener('resize', syncKeyboardViewport);

    // ---------- 4. Hit areas: every small control gets an invisible >=44px target ----------
    const MIN = 44;
    const TARGETS = 'button, a[href], [role="button"], [role="tab"], [role="radio"], [role="switch"], summary';
    let raf = 0;
    const expand = () => {
      raf = 0;
      const nodes = document.querySelectorAll<HTMLElement>(TARGETS);
      const reads: { el: HTMLElement; w: number; h: number }[] = [];
      nodes.forEach((el) => {
        if (el.dataset.hit === '1' || el.classList.contains('hit-44-sm') || el.classList.contains('hit-44-md')) return;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return;
        if (r.width >= MIN - 0.5 && r.height >= MIN - 0.5) return;
        reads.push({ el, w: r.width, h: r.height });
      });
      reads.forEach(({ el, w, h }) => {
        const cs = getComputedStyle(el);
        if (cs.position === 'static') el.style.position = 'relative';
        el.style.setProperty('--hx', `${Math.max(0, (MIN - w) / 2)}px`);
        el.style.setProperty('--hy', `${Math.max(0, (MIN - h) / 2)}px`);
        el.dataset.hit = '1';
        el.classList.add('hit-44-auto');
      });
    };
    // Tables become stacked cards on phones: copy each header label onto its cells.
    const labelTables = () => {
      document.querySelectorAll<HTMLTableElement>('table').forEach((table) => {
        const heads = Array.from(table.querySelectorAll('thead th')).map((th) => (th.textContent || '').trim());
        if (!heads.length) return;
        table.classList.add('m-cards');
        table.querySelectorAll('tbody tr').forEach((tr) => {
          Array.from(tr.children).forEach((td, i) => {
            const el = td as HTMLElement;
            if (!el.dataset.label && heads[i] && (el as HTMLTableCellElement).colSpan <= 1) el.dataset.label = heads[i];
          });
        });
      });
    };
    const schedule = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() =>
        window.setTimeout(() => {
          expand();
          labelTables();
        }, 120)
      );
    };
    const mo = new MutationObserver(schedule);
    mo.observe(document.body, { childList: true, subtree: true });
    schedule();

    return () => {
      mo.disconnect();
      if (raf) window.cancelAnimationFrame(raf);
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('pointerdown', onHapticDown);
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', finish);
      document.removeEventListener('pointercancel', finish);
      window.removeEventListener('spot:android-back', onSyntheticBack);
      document.removeEventListener('focusin', onFocusIn);
      vv?.removeEventListener('resize', onViewport);
      vv?.removeEventListener('scroll', syncKeyboardViewport);
      window.removeEventListener('resize', syncKeyboardViewport);
      rootEl.removeAttribute('data-spot-kb-open');
      rootEl.style.removeProperty('--spot-vv-top');
      rootEl.style.removeProperty('--spot-vv-height');
      removeNative?.();
    };
  }, []);

  return null;
}
