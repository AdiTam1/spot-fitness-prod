/**
 * Bounded JSON body reading. Protects expensive routes from huge payloads BEFORE any quota is spent:
 * a declared Content-Length over the cap is rejected without reading, and a body without (or lying about)
 * Content-Length is read as a stream and aborted once it exceeds the cap.
 */
export type BoundedJsonResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'too_large' | 'invalid_json' };

export function declaredContentLength(headers: Headers): number | null {
  const raw = headers.get('content-length');
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function exceedsDeclaredLimit(headers: Headers, maxBytes: number): boolean {
  const n = declaredContentLength(headers);
  return n !== null && n > maxBytes;
}

export async function readJsonBounded(request: Request, maxBytes: number): Promise<BoundedJsonResult> {
  if (exceedsDeclaredLimit(request.headers, maxBytes)) return { ok: false, reason: 'too_large' };
  const stream = request.body;
  if (!stream) return { ok: false, reason: 'invalid_json' };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, reason: 'too_large' };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  try {
    const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
}
