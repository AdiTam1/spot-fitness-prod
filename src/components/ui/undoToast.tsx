'use client';

import React from 'react';
import { notifications } from '@mantine/notifications';

/** One id for the "copied / cut" toasts, so the paste that follows replaces them instead of stacking under them. */
const CLIPBOARD_TOAST_ID = 'food-clipboard';

export function showClipboardToast(title: string, message: string): void {
  notifications.hide(CLIPBOARD_TOAST_ID);
  notifications.show({ id: CLIPBOARD_TOAST_ID, title, message, color: 'teal', autoClose: 3500 });
}

/** The app's "done, with בטל" toast (same look as the one of "בטל קבוצה"). */
export function showUndoToast(opts: {
  id: string;
  title: string;
  message: string;
  undoLabel: string;
  onUndo: () => void;
}): void {
  notifications.hide(CLIPBOARD_TOAST_ID);
  notifications.hide(opts.id);
  notifications.show({
    id: opts.id,
    title: opts.title,
    message: (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <span>{opts.message}</span>
        <button
          type="button"
          className="btn-surface"
          aria-label={opts.undoLabel}
          style={{ height: 34, padding: '0 14px', borderRadius: 999, fontSize: 13, fontWeight: 700, flexShrink: 0, cursor: 'pointer', boxShadow: 'none', border: '1px solid var(--border-subtle)' }}
          onClick={() => {
            notifications.hide(opts.id);
            opts.onUndo();
          }}
        >
          בטל
        </button>
      </div>
    ),
    color: 'teal',
    autoClose: 8000,
  });
}
