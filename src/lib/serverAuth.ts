import crypto from 'crypto';
import zlib from 'zlib';
import { NextRequest, NextResponse } from 'next/server';
import { AuthSessionUser } from '@/types/nutrition';

export const SESSION_COOKIE_NAME = 'spot_session_token';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 ימים למאמנים ומנהלים
const TRAINEE_SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 ימים למתאמנים (רציפות בחיבור PWA באייפון ובאפליקציה)

function getSessionTtlSeconds(role: AuthSessionUser['role']): number {
  return role === 'trainee' ? TRAINEE_SESSION_TTL_SECONDS : SESSION_TTL_SECONDS;
}

function getServerSecret(): string {
  const secret = process.env.AUTH_SECRET?.trim();
  if (secret) return secret;
  if (process.env.NODE_ENV === 'production') {
    // Fail closed: never sign or verify sessions with a guessable secret in production.
    throw new Error('AUTH_SECRET is required in production');
  }
  return 'spot-fitness-local-dev-only-secret';
}

const SCRYPT_PREFIX = 'scrypt$';
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

/**
 * Legacy password hash (HMAC-SHA256 with a constant salt). Kept ONLY to verify
 * hashes created before the scrypt migration; never use it for new passwords.
 */
function legacyHashPassword(plainPassword: string): string {
  return crypto
    .createHmac('sha256', 'spot-nutrition-os-salt-v1')
    .update(plainPassword.trim())
    .digest('hex');
}

/**
 * Hash a password with scrypt and a random per-password salt.
 * Format: scrypt$N$r$p$<saltHex>$<keyHex>
 */
export function hashPassword(plainPassword: string): string {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(plainPassword.trim(), salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `${SCRYPT_PREFIX}${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${key.toString('hex')}`;
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Verifies a password against a stored value. Supports:
 *  1. scrypt hashes (current format)
 *  2. legacy HMAC-SHA256 hex hashes (64 hex chars)
 *  3. legacy plaintext values (to be upgraded on login via passwordNeedsRehash)
 */
export function verifyPassword(plainInput: string, storedPasswordOrHash: string): boolean {
  const cleanInput = plainInput.trim();
  const stored = storedPasswordOrHash || '';
  if (!cleanInput || !stored) return false;

  if (stored.startsWith(SCRYPT_PREFIX)) {
    const parts = stored.slice(SCRYPT_PREFIX.length).split('$');
    if (parts.length !== 5) return false;
    const [nStr, rStr, pStr, saltHex, keyHex] = parts;
    const N = Number(nStr);
    const r = Number(rStr);
    const p = Number(pStr);
    if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
    if (N > 1 << 20 || r > 32 || p > 16) return false; // guard against hostile parameters
    try {
      const expected = Buffer.from(keyHex, 'hex');
      if (expected.length === 0) return false;
      const derived = crypto.scryptSync(cleanInput, Buffer.from(saltHex, 'hex'), expected.length, {
        N,
        r,
        p,
        maxmem: 256 * N * r,
      });
      return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
    } catch {
      return false;
    }
  }

  if (stored.length === 64 && /^[0-9a-f]+$/.test(stored)) {
    return safeEqualStrings(legacyHashPassword(cleanInput), stored);
  }

  // Legacy plaintext fallback (upgraded to scrypt on the next successful login).
  return safeEqualStrings(cleanInput, stored);
}

/** True when the stored value is not in the current scrypt format. */
export function passwordNeedsRehash(storedPasswordOrHash: string): boolean {
  return Boolean(storedPasswordOrHash) && !storedPasswordOrHash.startsWith(SCRYPT_PREFIX);
}

interface SignedPayload {
  user: AuthSessionUser;
  exp: number;
}

/**
 * יצירת טוקן חתום קריפטוגרפית (HMAC-SHA256) בצד השרת בלבד.
 * אם תוקף ינסה לשנות תו אחד בעוגייה (למשל לשנות role מ-trainee ל-coach),
 * החתימה הקריפטוגרפית תישבר והשרת ידחה את הבקשה מיד!
 */
export function signSessionToken(user: AuthSessionUser): string {
  const payload: SignedPayload = {
    user,
    exp: Math.floor(Date.now() / 1000) + getSessionTtlSeconds(user.role),
  };
  const payloadBase64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', getServerSecret())
    .update(payloadBase64)
    .digest('base64url');

  return `${payloadBase64}.${signature}`;
}

export function verifySessionToken(token: string | undefined): AuthSessionUser | null {
  if (!token || !token.includes('.')) return null;
  try {
    const [payloadBase64, providedSig] = token.split('.');
    if (!payloadBase64 || !providedSig) return null;

    const expectedSig = crypto
      .createHmac('sha256', getServerSecret())
      .update(payloadBase64)
      .digest('base64url');

    const sigBufferA = Buffer.from(providedSig);
    const sigBufferB = Buffer.from(expectedSig);

    // השוואה בטוחה מפני התקפות תזמון (Timing Attack)
    if (
      sigBufferA.length !== sigBufferB.length ||
      !crypto.timingSafeEqual(sigBufferA, sigBufferB)
    ) {
      return null;
    }

    const decoded = JSON.parse(
      Buffer.from(payloadBase64, 'base64url').toString('utf-8')
    ) as SignedPayload;

    if (!decoded.exp || decoded.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }

    // Reject validly-signed tokens of another kind (e.g. steps-sync) that carry no user.
    if (!decoded.user || typeof decoded.user !== 'object') {
      return null;
    }

    return decoded.user;
  } catch {
    return null;
  }
}

export function getSessionFromRequest(request: NextRequest): AuthSessionUser | null {
  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  return verifySessionToken(token);
}

export type SessionTokenDiagnosticStatus =
  | 'no_cookie'
  | 'malformed'
  | 'bad_sig'
  | 'expired'
  | 'valid';

export function inspectRequestSessionCookie(request: NextRequest): {
  status: SessionTokenDiagnosticStatus;
  uid?: string;
  role?: AuthSessionUser['role'];
  expiredAgoSec?: number;
  sv?: number;
  cookieLen: number;
} {
  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return { status: 'no_cookie', cookieLen: 0 };
  }
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0 || dotIdx === token.length - 1) {
    return { status: 'malformed', cookieLen: token.length };
  }
  try {
    const [payloadBase64, providedSig] = token.split('.');
    if (!payloadBase64 || !providedSig) {
      return { status: 'malformed', cookieLen: token.length };
    }
    const expectedSig = crypto
      .createHmac('sha256', getServerSecret())
      .update(payloadBase64)
      .digest('base64url');
    const sigBufferA = Buffer.from(providedSig);
    const sigBufferB = Buffer.from(expectedSig);
    const sigOk =
      sigBufferA.length === sigBufferB.length &&
      crypto.timingSafeEqual(sigBufferA, sigBufferB);

    let decoded: Partial<SignedPayload> | null = null;
    try {
      decoded = JSON.parse(
        Buffer.from(payloadBase64, 'base64url').toString('utf-8')
      ) as Partial<SignedPayload>;
    } catch {
      return {
        status: sigOk ? 'malformed' : 'bad_sig',
        cookieLen: token.length,
      };
    }

    const uid = decoded?.user?.id;
    const role = decoded?.user?.role;
    const sv = decoded?.user?.sv;
    if (!sigOk) {
      return { status: 'bad_sig', uid, role, sv, cookieLen: token.length };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (!decoded?.exp || decoded.exp < nowSec) {
      return {
        status: 'expired',
        uid,
        role,
        sv,
        expiredAgoSec: decoded?.exp ? Math.max(0, nowSec - decoded.exp) : undefined,
        cookieLen: token.length,
      };
    }
    if (!decoded.user) {
      return { status: 'malformed', cookieLen: token.length };
    }
    return { status: 'valid', uid, role, sv, cookieLen: token.length };
  } catch {
    return { status: 'malformed', cookieLen: token.length };
  }
}

interface ScopedStepsPayload {
  scope: 'steps-sync';
  traineeId: string;
  sv?: number;
  exp: number;
}

const STEPS_SYNC_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 ימים לסנכרון רקע אמין מה-APK

/**
 * יצירת טוקן ייעודי המוגבל אך ורק לסנכרון צעדים של מתאמן ספציפי (ללא גישה לארוחות או הגדרות מאמן).
 * מאפשר ל-WorkManager ברקע לסנכרן גם כשהאפליקציה נהרגה מהזיכרון והעוגייה של WebView טרם נטענה.
 */
export function signStepsSyncToken(
  traineeId: string,
  sessionVersion = 1
): string {
  const payload: ScopedStepsPayload = {
    scope: 'steps-sync',
    traineeId,
    sv: Math.max(1, Number(sessionVersion) || 1),
    exp: Math.floor(Date.now() / 1000) + STEPS_SYNC_TOKEN_TTL_SECONDS,
  };
  const payloadBase64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', getServerSecret())
    .update(payloadBase64)
    .digest('base64url');
  return `${payloadBase64}.${signature}`;
}

export function verifyStepsSyncToken(
  token: string | undefined | null
): { traineeId: string; sv: number } | null {
  if (!token || !token.includes('.')) return null;
  try {
    const [payloadBase64, providedSig] = token.split('.');
    if (!payloadBase64 || !providedSig) return null;

    const expectedSig = crypto
      .createHmac('sha256', getServerSecret())
      .update(payloadBase64)
      .digest('base64url');

    const sigA = Buffer.from(providedSig);
    const sigB = Buffer.from(expectedSig);
    if (sigA.length !== sigB.length || !crypto.timingSafeEqual(sigA, sigB)) {
      return null;
    }

    const decoded = JSON.parse(
      Buffer.from(payloadBase64, 'base64url').toString('utf-8')
    ) as Partial<ScopedStepsPayload>;

    if (
      decoded.scope !== 'steps-sync' ||
      typeof decoded.traineeId !== 'string' ||
      !decoded.traineeId ||
      !decoded.exp ||
      decoded.exp < Math.floor(Date.now() / 1000)
    ) {
      return null;
    }

    return {
      traineeId: decoded.traineeId,
      sv: Math.max(1, Number(decoded.sv) || 1),
    };
  } catch {
    return null;
  }
}

export function attachSessionCookie(
  response: NextResponse,
  user: AuthSessionUser
): NextResponse {
  const token = signSessionToken(user);
  response.cookies.set({
    name: SESSION_COOKIE_NAME,
    value: token,
    httpOnly: true, // חוסם גישה של JavaScript / XSS לעוגייה!
    sameSite: 'lax', // מגן מפני התקפות CSRF
    secure: process.env.NODE_ENV === 'production', // HTTPS בלבד בפרודקשן
    path: '/',
    maxAge: getSessionTtlSeconds(user.role),
  });
  return response;
}

export function clearSessionCookie(response: NextResponse): NextResponse {
  response.cookies.set({
    name: SESSION_COOKIE_NAME,
    value: '',
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: 0,
  });
  return response;
}

// הגנת Rate-Limiting בזיכרון השרת נגד ניסיונות פריצה (Brute Force) וניצול מכסת AI
const rateLimitStore = new Map<string, { count: number; resetAt: number }>();

export function checkRateLimit(
  key: string,
  maxRequests: number,
  windowSeconds: number
): { allowed: boolean; remaining: number; resetInSec: number } {
  const now = Date.now();
  const record = rateLimitStore.get(key);

  if (!record || now > record.resetAt) {
    rateLimitStore.set(key, {
      count: 1,
      resetAt: now + windowSeconds * 1000,
    });
    return {
      allowed: true,
      remaining: Math.max(0, maxRequests - 1),
      resetInSec: windowSeconds,
    };
  }

  const resetInSec = Math.max(1, Math.ceil((record.resetAt - now) / 1000));
  if (record.count >= maxRequests) {
    return { allowed: false, remaining: 0, resetInSec };
  }

  record.count += 1;
  return {
    allowed: true,
    remaining: Math.max(0, maxRequests - record.count),
    resetInSec,
  };
}

/**
 * Best-effort client IP. Prefers headers set by the hosting platform (which overwrite
 * client-supplied values) over the generic x-forwarded-for chain.
 */
export function getClientIp(request: NextRequest): string {
  const platformIp =
    request.headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim() ||
    request.headers.get('x-real-ip')?.trim();
  if (platformIp) return platformIp.slice(0, 64);
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return (forwarded || 'local-ip').slice(0, 64);
}

/**
 * מציץ למונה בזיכרון בלי לקדם אותו (לשימוש כשחלון ארוך יותר נכשל או להחזרת סטטוס).
 */
export function getRateLimitStatusInMemory(
  key: string,
  maxRequests: number
): { count: number; remaining: number } {
  const now = Date.now();
  const record = rateLimitStore.get(key);
  if (!record || now > record.resetAt) {
    return { count: 0, remaining: maxRequests };
  }
  return {
    count: record.count,
    remaining: Math.max(0, maxRequests - record.count),
  };
}

/**
 * אימות כותרת Origin / Host להגנה מפני CSRF בבקשות POST / DELETE
 */
export function verifyCsrfOrigin(request: NextRequest): boolean {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (
    secFetchSite &&
    secFetchSite !== 'same-origin' &&
    secFetchSite !== 'same-site' &&
    secFetchSite !== 'none'
  ) {
    return false;
  }
  const origin = request.headers.get('origin');
  const host = request.headers.get('host');
  if (!origin || !host) return true; // בקשות מאותו מקור ללא כותרת חיצונית
  try {
    const originUrl = new URL(origin);
    return originUrl.host === host;
  } catch {
    return false;
  }
}

/**
 * סינון וניקוי טקסט מתגיות HTML/Script זדוניות והגבלת אורך
 */
export function sanitizeText(input: unknown, maxLength = 250): string {
  if (typeof input !== 'string') return '';
  return input
    .replace(/[<>]/g, '')
    .replace(/javascript:/gi, '')
    .trim()
    .slice(0, maxLength);
}

/**
 * ולידציה של מספרים למניעת ערכים שליליים, NaN או Infinity
 */
export function sanitizeNumber(
  input: unknown,
  min = 0,
  max = 100000,
  fallback = 0
): number {
  const num = Number(input);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
}

/**
 * Random temporary password (no ambiguous characters: 0/O, 1/l/I) for accounts a coach/admin opens
 * without choosing a password. Shown to the creator once; the user should change it afterwards.
 */
export function generateTemporaryPassword(length = 12): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}

/**
 * יצירת מזהה UUIDv4 קריפטוגרפי בלתי ניתן לניחוש (מונע ID Enumeration)
 */
export function generateSecureId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}


/** Short-lived signed blob for a named purpose (e.g. an AI analysis proposal). Stateless: nothing is stored server-side. */
/** Longest token verifyScopedBlob accepts; signScopedBlob callers can check against it before handing a token out. */
export const MAX_SCOPED_BLOB_LENGTH = 60_000;
/** Compressed payloads start with this marker ('~' is not in the base64url alphabet, so old tokens never match). */
const COMPRESSED_PREFIX = 'z~';
/** Inflated payload cap: a forged-but-unsigned token never reaches inflate, this only bounds our own tokens. */
const MAX_INFLATED_BYTES = 400_000;

/**
 * Signed, expiring blob for stateless round trips (an agent gets it and sends it back).
 * `compress` deflates the JSON first: AI proposals are mostly repeated keys and Hebrew text (2 bytes per letter,
 * x4/3 again in base64), so they shrink several times — less transfer both ways and far from the length cap.
 */
export function signScopedBlob(scope: string, data: unknown, ttlSeconds: number, opts?: { compress?: boolean }): string {
  const json = Buffer.from(JSON.stringify({ s: scope, d: data, exp: Math.floor(Date.now() / 1000) + ttlSeconds }));
  const payloadBase64 = opts?.compress
    ? `${COMPRESSED_PREFIX}${zlib.deflateRawSync(json).toString('base64url')}`
    : json.toString('base64url');
  const signature = crypto.createHmac('sha256', getServerSecret()).update(payloadBase64).digest('base64url');
  return `${payloadBase64}.${signature}`;
}

export function verifyScopedBlob<T>(scope: string, token: unknown): T | null {
  if (typeof token !== 'string' || token.length > MAX_SCOPED_BLOB_LENGTH || !token.includes('.')) return null;
  try {
    const [payloadBase64, providedSig] = token.split('.');
    if (!payloadBase64 || !providedSig) return null;
    const expected = crypto.createHmac('sha256', getServerSecret()).update(payloadBase64).digest('base64url');
    const a = Buffer.from(providedSig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const raw = payloadBase64.startsWith(COMPRESSED_PREFIX)
      ? zlib.inflateRawSync(Buffer.from(payloadBase64.slice(COMPRESSED_PREFIX.length), 'base64url'), {
          maxOutputLength: MAX_INFLATED_BYTES,
        })
      : Buffer.from(payloadBase64, 'base64url');
    const decoded = JSON.parse(raw.toString('utf-8')) as { s?: string; d?: T; exp?: number };
    if (decoded.s !== scope || !decoded.exp || decoded.exp < Math.floor(Date.now() / 1000)) return null;
    return (decoded.d ?? null) as T | null;
  } catch {
    return null;
  }
}
