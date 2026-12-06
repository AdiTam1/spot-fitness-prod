'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ImageOff, RotateCw } from 'lucide-react';

/** Delays before automatic retries (ms). Long enough to ride out a tunnel / weak-signal spell. */
const RETRY_DELAYS_MS = [1000, 2500, 5000, 10000];
/** An image that neither loads nor errors (stalled connection) is restarted after this long. */
const STALL_MS = 15000;

type Props = Omit<React.ImgHTMLAttributes<HTMLImageElement>, 'src' | 'alt' | 'style'> & {
  src: string;
  alt: string;
  style?: React.CSSProperties;
};

/**
 * Drop-in <img> for photos that must survive an unstable connection:
 *  - while loading it shows a skeleton (and hides the alt text / broken-image glyph that browsers draw);
 *  - on failure it retries automatically with backoff, immediately again when the network comes back
 *    (`online`) or the app returns to the foreground, and restarts a stalled request;
 *  - when retries run out it shows a placeholder with a tap-to-retry action instead of a broken image.
 * Layout styles are applied to whichever element is shown, so the box never changes size.
 * The URL is never modified (signed media URLs must stay byte-identical).
 */
export function ResilientImage({ src, alt, style, onLoad, onError, onClick, ...rest }: Props) {
  const [status, setStatus] = useState<'loading' | 'loaded' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const retryable = /^https?:|^\//.test(src); // data:/blob: sources are local; retrying cannot help

  // New source: start over.
  useEffect(() => {
    setStatus('loading');
    setAttempt(0);
  }, [src]);

  const retryNow = useCallback(() => {
    setStatus('loading');
    setAttempt((a) => a + 1);
  }, []);

  // Image already complete (cache) before React attached the handlers.
  useEffect(() => {
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) setStatus('loaded');
  }, [attempt, src]);

  // Stalled request: neither load nor error.
  useEffect(() => {
    if (status !== 'loading' || !retryable) return;
    const t = window.setTimeout(() => {
      if (attempt < RETRY_DELAYS_MS.length) setAttempt((a) => a + 1);
      else setStatus('failed');
    }, STALL_MS);
    return () => window.clearTimeout(t);
  }, [status, attempt, retryable]);

  // Automatic retries with backoff while "failed" but attempts remain; also on network / foreground.
  useEffect(() => {
    if (status !== 'failed' || !retryable) return;
    let timer: number | undefined;
    if (attempt < RETRY_DELAYS_MS.length) {
      timer = window.setTimeout(retryNow, RETRY_DELAYS_MS[attempt]);
    }
    const onOnline = () => retryNow();
    const onVisible = () => {
      if (document.visibilityState === 'visible') retryNow();
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      if (timer) window.clearTimeout(timer);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [status, attempt, retryable, retryNow]);

  const exhausted = status === 'failed' && (!retryable || attempt >= RETRY_DELAYS_MS.length);

  if (exhausted) {
    const w = typeof style?.width === 'number' ? style.width : undefined;
    const compact = w !== undefined && w <= 96;
    const { objectFit: _of, cursor: _c, transform: _t, transition: _tr, ...box } = style ?? {};
    void _of; void _c; void _t; void _tr;
    return (
      <span
        role="button"
        tabIndex={0}
        aria-label={`${alt} — לא נטענה, לחץ לניסיון חוזר`}
        onClick={(e) => {
          e.stopPropagation();
          retryNow();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            retryNow();
          }
        }}
        style={{
          ...box,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 6,
          background: 'var(--surface-2)',
          color: 'var(--text-2)',
          fontSize: 12,
          fontWeight: 600,
          textAlign: 'center',
          cursor: 'pointer',
          boxSizing: 'border-box',
        }}
      >
        <ImageOff size={compact ? 18 : 28} aria-hidden />
        {!compact && (
          <>
            <span>התמונה לא נטענה</span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--text)' }}>
              <RotateCw size={13} aria-hidden /> נסה שוב
            </span>
          </>
        )}
      </span>
    );
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      {...rest}
      key={attempt}
      ref={imgRef}
      src={src}
      alt={alt}
      className={[rest.className, status !== 'loaded' ? 'spot-img-loading' : ''].filter(Boolean).join(' ') || undefined}
      onClick={status === 'loaded' ? onClick : undefined}
      onLoad={(e) => {
        setStatus('loaded');
        onLoad?.(e);
      }}
      onError={(e) => {
        setStatus('failed');
        onError?.(e);
      }}
      style={{
        ...style,
        // Hide the browser's alt text / broken glyph until the picture is really there.
        ...(status !== 'loaded' ? { color: 'transparent' } : null),
      }}
    />
  );
}
