/**
 * Charge-once / refund-once wrapper around an expensive provider call.
 * - `charge()` runs before the first call only; a falsy result blocks the call (`onBlocked` throws).
 * - After a call that produced nothing because of a SYSTEM fault, `refund()` runs once.
 *   Not refunded: user cancellation, and content blocks (the user's own input was refused by the model).
 */
export interface ChargedCallResult {
  parsed: unknown;
  cancelled?: boolean;
  finishReason?: string;
}

const CONTENT_BLOCK_FINISH_REASONS = new Set([
  'SAFETY',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'IMAGE_SAFETY',
  'RECITATION',
]);

export function isSystemFault(res: ChargedCallResult): boolean {
  if (res.parsed) return false;
  if (res.cancelled) return false;
  if (res.finishReason && CONTENT_BLOCK_FINISH_REASONS.has(res.finishReason.toUpperCase())) return false;
  return true;
}

export function createChargedCaller<A extends unknown[], R extends ChargedCallResult>(deps: {
  charge: () => Promise<boolean>;
  onBlocked: () => never;
  refund: () => Promise<unknown>;
  call: (...args: A) => Promise<R>;
}): (...args: A) => Promise<R> {
  let charged = false;
  let refunded = false;
  return async (...args: A): Promise<R> => {
    if (!charged) {
      if (!(await deps.charge())) deps.onBlocked();
      charged = true;
    }
    const res = await deps.call(...args);
    if (charged && !refunded && isSystemFault(res)) {
      refunded = true;
      await deps.refund().catch(() => undefined);
    }
    return res;
  };
}
