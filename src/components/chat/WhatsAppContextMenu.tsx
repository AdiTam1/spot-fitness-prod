'use client';

import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface WhatsAppContextMenuItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  danger?: boolean;
  disabled?: boolean;
  /** Consecutive items with `inRow` share one line, each as an icon with a small caption. */
  inRow?: boolean;
  onSelect: () => void | Promise<void>;
}

export interface WhatsAppContextMenuAnchor {
  x: number;
  y: number;
  rect?: {
    top: number;
    bottom: number;
    left: number;
    right: number;
    width: number;
    height: number;
  };
}

export function anchorFromPointerEvent(e: {
  clientX: number;
  clientY: number;
  currentTarget?: EventTarget | null;
}): WhatsAppContextMenuAnchor {
  const target = e.currentTarget;
  if (target && target instanceof Element) {
    const r = target.getBoundingClientRect();
    return {
      x: e.clientX || r.left + r.width / 2,
      y: e.clientY || r.bottom,
      rect: {
        top: r.top,
        bottom: r.bottom,
        left: r.left,
        right: r.right,
        width: r.width,
        height: r.height,
      },
    };
  }
  return { x: e.clientX, y: e.clientY };
}

interface WhatsAppContextMenuProps {
  opened: boolean;
  onClose: () => void;
  anchor?: WhatsAppContextMenuAnchor | null;
  previewTitle?: string;
  previewSubtitle?: string;
  previewBadge?: string;
  items: WhatsAppContextMenuItem[];
  zIndex?: number;
}

/**
 * Non-blocking WhatsApp-style floating menu bubble anchored to the tapped button or row,
 * dismissing automatically when interacting outside without blocking other controls on the page.
 */
export function WhatsAppContextMenu({
  opened,
  onClose,
  anchor,
  previewTitle,
  items,
  zIndex = 440,
}: WhatsAppContextMenuProps) {
  const [mounted, setMounted] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const openedAtRef = useRef<number>(0);
  const [pos, setPos] = useState<{
    top: number;
    left: number;
    originY: 'top' | 'bottom';
    originX: 'left' | 'right';
    ready: boolean;
  }>({
    top: 100,
    left: 16,
    originY: 'top',
    originX: 'left',
    ready: false,
  });

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (opened) {
      openedAtRef.current = Date.now();
    } else {
      setPos((p) => (p.ready ? { ...p, ready: false } : p));
    }
  }, [opened]);

  useLayoutEffect(() => {
    if (!opened || !mounted || typeof window === 'undefined') return;
    const el = menuRef.current;
    const vw = window.innerWidth;
    const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    const menuW = el ? el.offsetWidth || 190 : 190;
    const menuH = el ? el.offsetHeight || items.length * 41 : items.length * 41;

    const marginX = 12;
    const marginTop = 16;
    const marginBottom = 16;

    let rawLeft: number;
    if (anchor?.rect) {
      rawLeft =
        anchor.rect.left < vw / 2
          ? anchor.rect.left
          : anchor.rect.right - menuW;
    } else if (anchor) {
      rawLeft = anchor.x < vw / 2 ? anchor.x - 16 : anchor.x - menuW + 16;
    } else {
      rawLeft = (vw - menuW) / 2;
    }
    const left = Math.max(marginX, Math.min(vw - menuW - marginX, Math.round(rawLeft)));

    const refBottom = anchor?.rect ? anchor.rect.bottom : anchor ? anchor.y : vh / 2;
    const refTop = anchor?.rect ? anchor.rect.top : anchor ? anchor.y : vh / 2;
    const spaceBelow = vh - marginBottom - refBottom;
    const spaceAbove = refTop - marginTop;

    let top: number;
    let originY: 'top' | 'bottom' = 'top';
    if (spaceBelow >= menuH + 6 || spaceBelow >= spaceAbove) {
      top = Math.min(vh - menuH - marginBottom, Math.max(marginTop, Math.round(refBottom + 6)));
      originY = 'top';
    } else {
      top = Math.max(marginTop, Math.min(vh - menuH - marginBottom, Math.round(refTop - menuH - 6)));
      originY = 'bottom';
    }

    const anchorCenterX = anchor?.rect
      ? (anchor.rect.left + anchor.rect.right) / 2
      : anchor?.x ?? left + menuW / 2;
    const originX: 'left' | 'right' = anchorCenterX < left + menuW / 2 ? 'left' : 'right';

    setPos({ top, left, originY, originX, ready: true });
  }, [opened, mounted, anchor, items.length]);

  useEffect(() => {
    if (!opened) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    // Passive non-blocking outside dismissal: allows taps on other page buttons/controls to act immediately.
    const onOutsidePointerDown = (e: PointerEvent) => {
      if (Date.now() - openedAtRef.current < 90) return;
      const target = e.target as Node | null;
      if (menuRef.current && target && menuRef.current.contains(target)) return;
      onClose();
    };
    const scrollStarts = new WeakMap<EventTarget, { x: number; y: number }>();
    const onScroll = (e: Event) => {
      if (Date.now() - openedAtRef.current < 120) return;
      const t = e.target;
      if (t && t instanceof Element && menuRef.current?.contains(t)) return;
      const el = t instanceof Element ? t : document.documentElement;
      const curX = el.scrollLeft ?? window.scrollX;
      const curY = el.scrollTop ?? window.scrollY;
      const prev = scrollStarts.get(e.target || window);
      if (!prev) {
        scrollStarts.set(e.target || window, { x: curX, y: curY });
        return;
      }
      if (Math.abs(curX - prev.x) > 8 || Math.abs(curY - prev.y) > 8) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onOutsidePointerDown, { capture: true, passive: true });
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onOutsidePointerDown, true);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [opened, onClose]);

  if (!opened || !mounted || typeof document === 'undefined' || items.length === 0) {
    return null;
  }

  const groups: WhatsAppContextMenuItem[][] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (item.inRow && last?.[0].inRow) last.push(item);
    else groups.push([item]);
  }

  const renderItem = (item: WhatsAppContextMenuItem) => (
    <button
      key={item.id}
      type="button"
      role="menuitem"
      disabled={item.disabled}
      onClick={() => {
        if (item.disabled) return;
        onClose();
        void item.onSelect();
      }}
      className="spot-wa-menu-item"
      style={{
        ...(item.inRow ? { flex: '1 1 0', minWidth: 0, borderTop: 0 } : { width: '100%' }),
        minHeight: 40,
        padding: item.inRow ? '7px 2px' : '6px 12px',
        lineHeight: 1.3,
        borderLeft: 0,
        borderRight: 0,
        borderBottom: 0,
        background: 'transparent',
        color: item.disabled
          ? 'var(--text-3)'
          : item.danger
          ? 'var(--danger-text)'
          : 'var(--text)',
        display: 'flex',
        flexDirection: item.inRow ? 'column-reverse' : 'row',
        alignItems: 'center',
        justifyContent: item.inRow ? 'center' : 'space-between',
        gap: item.inRow ? 4 : 12,
        fontFamily: 'inherit',
        fontSize: item.inRow ? 12 : 13.5,
        fontWeight: 600,
        textAlign: 'right',
        cursor: item.disabled ? 'not-allowed' : 'pointer',
      }}
    >
      <span>{item.label}</span>
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          opacity: item.danger ? 0.95 : 0.85,
          flexShrink: 0,
        }}
      >
        {item.icon}
      </span>
    </button>
  );

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={previewTitle ? `אפשרויות עבור ${previewTitle}` : 'תפריט אפשרויות'}
      dir="rtl"
      onContextMenu={(e) => e.preventDefault()}
      className="spot-wa-menu-bubble"
      style={{
        position: 'fixed',
        top: pos.top,
        left: pos.left,
        minWidth: 184,
        maxWidth: 'min(264px, calc(100vw - 24px))',
        zIndex,
        borderRadius: 14,
        overflowX: 'hidden',
        overflowY: 'auto',
        maxHeight: 'calc(100dvh - 32px)',
        opacity: pos.ready ? 1 : 0,
        transformOrigin: `${pos.originY} ${pos.originX}`,
        animation: pos.ready
          ? 'spotWaBubbleIn 180ms cubic-bezier(0.22, 1.24, 0.36, 1) forwards'
          : undefined,
      }}
    >
      <style>{`
        @keyframes spotWaBubbleIn {
          0% {
            opacity: 0;
            transform: scale(0.84);
          }
          100% {
            opacity: 1;
            transform: scale(1);
          }
        }
      `}</style>
      {groups.map((g) =>
        g[0].inRow ? (
          <div key={g[0].id} role="group" className="spot-wa-menu-row" style={{ display: 'flex' }}>
            {g.map(renderItem)}
          </div>
        ) : (
          renderItem(g[0])
        )
      )}
    </div>,
    document.body
  );
}
