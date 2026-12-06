'use client';

import { ResilientImage } from './ResilientImage';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Modal } from '@mantine/core';
import { Minus, Plus, X } from 'lucide-react';
import { GlassButton } from './GlassButton';

interface ImageLightboxProps {
  /** Images to show; the lightbox is closed when `index` is null or out of range. */
  images: string[];
  index: number | null;
  onIndexChange?: (next: number) => void;
  onClose: () => void;
  zIndex?: number;
  alt?: string;
  /** Optional caption per image, shown under the top bar. */
  captions?: string[];
}

const MIN_SCALE = 1;
const MAX_SCALE = 5;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * Full-screen image viewer: always has an explicit close button (top), plus
 * zoom in/out/reset buttons, wheel zoom, double-tap zoom, drag-to-pan and pinch.
 */
export function ImageLightbox({ images, index, onIndexChange, onClose, zIndex = 340, alt = 'תמונה', captions }: ImageLightboxProps) {
  const opened = index !== null && index >= 0 && index < images.length;
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [dismissY, setDismissY] = useState(0);
  const [swipingDown, setSwipingDown] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const swipeGestureRef = useRef<{
    startX: number;
    startY: number;
    startTime: number;
    eligibleDismiss: boolean;
    mode: 'dismiss' | 'horiz' | null;
  } | null>(null);
  const pinchRef = useRef<{ dist: number; scale: number } | null>(null);
  const lastTapRef = useRef(0);

  const reset = useCallback(() => {
    setScale(1);
    setOffset({ x: 0, y: 0 });
    setDismissY(0);
    setSwipingDown(false);
  }, []);

  useEffect(() => {
    reset();
  }, [index, reset]);

  const limitOffset = useCallback(
    (o: { x: number; y: number }, s: number) => {
      const st = stageRef.current;
      const mx = st ? ((s - 1) * st.clientWidth) / 2 : 0;
      const my = st ? ((s - 1) * st.clientHeight) / 2 : 0;
      return { x: clamp(o.x, -mx, mx), y: clamp(o.y, -my, my) };
    },
    []
  );

  const zoomTo = useCallback(
    (next: number) => {
      const s = clamp(Math.round(next * 100) / 100, MIN_SCALE, MAX_SCALE);
      if (s <= 1.04) {
        reset();
        return;
      }
      setScale(s);
      setOffset((o) => limitOffset(o, s));
    },
    [limitOffset, reset]
  );

  const step = (delta: number) => {
    if (index === null || !onIndexChange) return;
    const next = index + delta;
    if (next >= 0 && next < images.length) onIndexChange(next);
  };

  if (!opened || index === null) return null;
  const src = images[index];
  const backdropOpacity = Math.max(0.25, 1 - dismissY / 360);

  return (
    <Modal
      opened
      onClose={onClose}
      fullScreen
      withCloseButton={false}
      zIndex={zIndex}
      styles={{
        content: {
          background: `rgba(5, 6, 8, ${backdropOpacity})`,
          color: '#fff',
          display: 'flex',
          flexDirection: 'column',
          transition: swipingDown ? 'none' : 'background 0.18s ease',
        },
        body: { padding: 0, flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' },
      }}
    >
      <div
        style={{
          padding: 'calc(var(--sa-top, 0px) + 12px) 16px 10px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexShrink: 0,
        }}
      >
        <GlassButton label="סגור תמונה" size={48} onClick={onClose}>
          <X size={22} strokeWidth={2.4} />
        </GlassButton>
        {images.length > 1 && (
          <span className="num-mono ltr-num" style={{ fontSize: 14, fontWeight: 700 }}>
            {index + 1} / {images.length}
          </span>
        )}
        <div style={{ display: 'flex', gap: 8, direction: 'ltr' }}>
          <GlassButton label="הקטן" size={44} onClick={() => zoomTo(scale / 1.4)}>
            <Minus size={18} />
          </GlassButton>
          <GlassButton label="הגדל" size={44} onClick={() => zoomTo(scale * 1.4)}>
            <Plus size={18} />
          </GlassButton>
        </div>
      </div>

      {captions?.[index] && (
        <div style={{ padding: '0 16px 6px', textAlign: 'center', fontSize: 14, fontWeight: 600, flexShrink: 0 }}>
          {captions[index]}
        </div>
      )}

      <div
        ref={stageRef}
        dir="ltr"
        onWheel={(e) => zoomTo(scale * (e.deltaY < 0 ? 1.15 : 0.87))}
        onPointerDown={(e) => {
          if (e.pointerType === 'touch') return; // touch is handled by the touch handlers below
          if (scale > 1.04) dragRef.current = { x: e.clientX, y: e.clientY, ox: offset.x, oy: offset.y };
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d || e.pointerType === 'touch') return;
          setOffset(limitOffset({ x: d.ox + e.clientX - d.x, y: d.oy + e.clientY - d.y }, scale));
        }}
        onPointerUp={() => {
          dragRef.current = null;
        }}
        onPointerLeave={() => {
          dragRef.current = null;
        }}
        onDoubleClick={() => (scale > 1.04 ? reset() : zoomTo(2.5))}
        onTouchStart={(e) => {
          if (e.touches.length === 2) {
            const [a, b] = [e.touches[0], e.touches[1]];
            pinchRef.current = { dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), scale };
            dragRef.current = null;
            swipeGestureRef.current = null;
            setDismissY(0);
            setSwipingDown(false);
          } else if (e.touches.length === 1) {
            const t = e.touches[0];
            const now = Date.now();
            if (now - lastTapRef.current < 280) {
              if (scale > 1.04) reset();
              else zoomTo(2.5);
              lastTapRef.current = 0;
              swipeGestureRef.current = null;
              return;
            }
            lastTapRef.current = now;
            if (scale > 1.04) {
              dragRef.current = { x: t.clientX, y: t.clientY, ox: offset.x, oy: offset.y };
              swipeGestureRef.current = null;
            } else {
              const winH = typeof window !== 'undefined' ? window.innerHeight : 800;
              swipeGestureRef.current = {
                startX: t.clientX,
                startY: t.clientY,
                startTime: now,
                eligibleDismiss: t.clientY <= winH * 0.78,
                mode: null,
              };
            }
          }
        }}
        onTouchMove={(e) => {
          if (e.touches.length === 2 && pinchRef.current) {
            const [a, b] = [e.touches[0], e.touches[1]];
            const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
            zoomTo((pinchRef.current.scale * dist) / pinchRef.current.dist);
          } else if (e.touches.length === 1 && dragRef.current && scale > 1.04) {
            const t = e.touches[0];
            const d = dragRef.current;
            setOffset(limitOffset({ x: d.ox + t.clientX - d.x, y: d.oy + t.clientY - d.y }, scale));
          } else if (e.touches.length === 1 && swipeGestureRef.current && scale <= 1.04) {
            const t = e.touches[0];
            const g = swipeGestureRef.current;
            const dx = t.clientX - g.startX;
            const dy = t.clientY - g.startY;
            if (!g.mode) {
              if (g.eligibleDismiss && dy > 10 && dy > Math.abs(dx) * 1.1) {
                g.mode = 'dismiss';
                setSwipingDown(true);
              } else if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.1) {
                g.mode = 'horiz';
              }
            }
            if (g.mode === 'dismiss') {
              setDismissY(Math.max(0, dy));
            }
          }
        }}
        onTouchEnd={(e) => {
          if (e.touches.length < 2) pinchRef.current = null;
          if (e.touches.length === 0) {
            dragRef.current = null;
            const g = swipeGestureRef.current;
            swipeGestureRef.current = null;
            setSwipingDown(false);
            if (g) {
              const t = e.changedTouches[0];
              if (t && g.mode === 'dismiss') {
                const dy = t.clientY - g.startY;
                const elapsed = Date.now() - g.startTime;
                if (dy >= 72 || (dy >= 42 && elapsed < 260)) {
                  setDismissY(0);
                  onClose();
                  return;
                }
              } else if (t && g.mode === 'horiz' && images.length > 1 && onIndexChange) {
                const dx = t.clientX - g.startX;
                const dy = t.clientY - g.startY;
                if (Math.abs(dx) >= 34 && Math.abs(dx) > Math.abs(dy) * 1.1) {
                  step(dx < 0 ? 1 : -1);
                }
              }
            }
            setDismissY(0);
          }
        }}
        onTouchCancel={() => {
          dragRef.current = null;
          swipeGestureRef.current = null;
          setSwipingDown(false);
          setDismissY(0);
        }}
        style={{
          flex: 1,
          minHeight: 0,
          overflow: 'hidden',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          touchAction: 'none',
          userSelect: 'none',
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <ResilientImage
          src={src}
          alt={alt}
          draggable={false}
          style={{
            maxWidth: '100%',
            maxHeight: '100%',
            objectFit: 'contain',
            transform: `translate3d(${offset.x}px, ${offset.y + dismissY}px, 0) scale(${scale})`,
            transition: dragRef.current || pinchRef.current || swipingDown ? 'none' : 'transform 0.18s ease',
            cursor: scale > 1.04 ? 'grab' : 'zoom-in',
          }}
        />
      </div>

      <div
        style={{
          padding: '10px 16px calc(var(--sa-bottom, 0px) + 14px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 10,
          flexShrink: 0,
          fontSize: 12.5,
          color: 'rgba(255,255,255,0.7)',
        }}
      >
        {images.length > 1 && onIndexChange && (
          <button
            type="button"
            disabled={index <= 0}
            onClick={() => step(-1)}
            className="glass"
            style={{ height: 40, padding: '0 16px', borderRadius: 999, color: '#fff', cursor: 'pointer', opacity: index <= 0 ? 0.4 : 1 }}
          >
            הקודמת
          </button>
        )}
        {scale > 1.04 ? (
          <button
            type="button"
            onClick={reset}
            className="glass"
            style={{ height: 40, padding: '0 16px', borderRadius: 999, color: '#fff', cursor: 'pointer' }}
          >
            ×{scale.toFixed(1)} · איפוס
          </button>
        ) : (
          <span>הקש פעמיים או צבוט להגדלה</span>
        )}
        {images.length > 1 && onIndexChange && (
          <button
            type="button"
            disabled={index >= images.length - 1}
            onClick={() => step(1)}
            className="glass"
            style={{ height: 40, padding: '0 16px', borderRadius: 999, color: '#fff', cursor: 'pointer', opacity: index >= images.length - 1 ? 0.4 : 1 }}
          >
            הבאה
          </button>
        )}
      </div>
    </Modal>
  );
}
