'use client';

import type { ReactNode } from 'react';
import { MotionConfig } from 'framer-motion';

/** Makes every framer-motion animation honour the OS "reduce motion" setting (transform animations are dropped). */
export function MotionProvider({ children }: { children: ReactNode }) {
  return <MotionConfig reducedMotion="user">{children}</MotionConfig>;
}
