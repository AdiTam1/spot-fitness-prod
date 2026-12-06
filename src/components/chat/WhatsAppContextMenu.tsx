'use client';

import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';

export interface WhatsAppContextMenuItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onSelect: () => void | Promise<void>;
}

interface WhatsAppContextMenuProps {
  opened: boolean;
  onClose: () => void;
  previewTitle?: string;
  previewSubtitle?: string;
  previewBadge?: string;
  items: WhatsAppContextMenuItem[];
  zIndex?: number;
}

/**
 * WhatsApp-style blurred dark context menu for food dishes, nested components, and chat bubbles.
 */
export function WhatsAppContextMenu({
  opened,
  onClose,
  previewTitle,
  previewSubtitle,
  previewBadge,
  items,
  zIndex = 440,
}: WhatsAppContextMenuProps) {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  useEffect(() => {
    if (!opened) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [opened, onClose]);

  if (!opened || !mounted || typeof document === 'undefined') {
    return null;
  }

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={previewTitle ? `אפשרויות עבור ${previewTitle}` : 'תפריט אפשרויות'}
      dir="rtl"
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
      onContextMenu={(e) => e.preventDefault()}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex,
        background: 'rgba(6, 8, 12, 0.58)',
        backdropFilter: 'blur(18px) saturate(1.25)',
        WebkitBackdropFilter: 'blur(18px) saturate(1.25)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '24px 18px calc(var(--sa-bottom, 0px) + 24px)',
        animation: 'spotCtxFade 140ms cubic-bezier(0.22, 1, 0.36, 1)',
      }}
    >
      <style>{`
        @keyframes spotCtxFade {
          from { opacity: 0; }
          to { opacity: 1; }
        }
        @keyframes spotCtxPop {
          from { opacity: 0; transform: scale(0.94) translateY(8px); }
          to { opacity: 1; transform: scale(1) translateY(0); }
        }
      `}</style>
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 'min(340px, 100%)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          animation: 'spotCtxPop 160ms cubic-bezier(0.22, 1, 0.36, 1)',
        }}
      >
        {(previewTitle || previewSubtitle) && (
          <div
            style={{
              background: 'rgba(29, 32, 41, 0.94)',
              border: '1px solid rgba(255, 255, 255, 0.14)',
              borderRadius: 18,
              padding: '12px 15px',
              boxShadow: '0 18px 44px rgba(0, 0, 0, 0.45)',
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
              color: '#f8fafc',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              {previewTitle && (
                <span
                  style={{
                    fontSize: 15,
                    fontWeight: 700,
                    color: '#ffffff',
                    lineHeight: 1.3,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    display: '-webkit-box',
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: 'vertical',
                  }}
                >
                  {previewTitle}
                </span>
              )}
              {previewBadge && (
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 700,
                    padding: '2px 8px',
                    borderRadius: 999,
                    background: 'rgba(255, 255, 255, 0.12)',
                    color: 'rgba(255, 255, 255, 0.85)',
                    flexShrink: 0,
                  }}
                >
                  {previewBadge}
                </span>
              )}
            </div>
            {previewSubtitle && (
              <span
                style={{
                  fontSize: 12.5,
                  color: 'rgba(226, 232, 240, 0.78)',
                  lineHeight: 1.4,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  display: '-webkit-box',
                  WebkitLineClamp: 3,
                  WebkitBoxOrient: 'vertical',
                }}
              >
                {previewSubtitle}
              </span>
            )}
          </div>
        )}

        <div
          role="menu"
          style={{
            background: 'rgba(27, 29, 36, 0.96)',
            border: '1px solid rgba(255, 255, 255, 0.13)',
            borderRadius: 18,
            overflow: 'hidden',
            boxShadow: '0 22px 52px rgba(0, 0, 0, 0.52)',
          }}
        >
          {items.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              autoFocus={idx === 0}
              onClick={() => {
                if (item.disabled) return;
                onClose();
                void item.onSelect();
              }}
              style={{
                width: '100%',
                minHeight: 50,
                padding: '12px 16px',
                border: 0,
                borderTop: idx > 0 ? '1px solid rgba(255, 255, 255, 0.08)' : 'none',
                background: 'transparent',
                color: item.disabled
                  ? 'rgba(255, 255, 255, 0.35)'
                  : item.danger
                  ? '#ff6b6b'
                  : '#f8fafc',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                fontFamily: 'inherit',
                fontSize: 15,
                fontWeight: 600,
                textAlign: 'right',
                cursor: item.disabled ? 'not-allowed' : 'pointer',
              }}
            >
              <span>{item.label}</span>
              <span style={{ display: 'inline-flex', alignItems: 'center', opacity: 0.92 }}>
                {item.icon}
              </span>
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={onClose}
          style={{
            height: 46,
            borderRadius: 16,
            border: '1px solid rgba(255, 255, 255, 0.12)',
            background: 'rgba(27, 29, 36, 0.88)',
            color: 'rgba(255, 255, 255, 0.85)',
            fontFamily: 'inherit',
            fontSize: 14,
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          ביטול
        </button>
      </div>
    </div>,
    document.body
  );
}
