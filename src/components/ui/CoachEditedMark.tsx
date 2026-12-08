'use client';

import React, { useEffect, useState } from 'react';
import { Tooltip } from '@mantine/core';
import { Pencil } from 'lucide-react';

/**
 * Small pencil next to a meal title: "the coach edited this meal". The full text lives in a tooltip, which opens on hover
 * (desktop) and on tap (phones have no hover). A tap on it does not open the meal: the mark usually sits inside the meal
 * card's own button, so the click is stopped here.
 */
export function CoachEditedMark({ coachName }: { coachName?: string }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => setOpen(false), 2500);
    return () => clearTimeout(t);
  }, [open]);
  const label = coachName ? `נערך ע״י ${coachName}` : 'נערך ע״י המאמן';
  return (
    <Tooltip label={label} opened={open} withArrow position="top" events={{ hover: false, focus: false, touch: false }}>
      <span
        role="img"
        aria-label={label}
        tabIndex={0}
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          setOpen((v) => !v);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.stopPropagation();
            e.preventDefault();
            setOpen((v) => !v);
          }
        }}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 22,
          height: 22,
          borderRadius: 999,
          background: 'var(--sel-bg)',
          color: 'var(--sel-text)',
          border: '1px solid var(--sel-border)',
          flex: 'none',
          cursor: 'help',
        }}
      >
        <Pencil size={12} strokeWidth={2.4} aria-hidden="true" />
      </span>
    </Tooltip>
  );
}
