import { NextRequest, NextResponse } from 'next/server';

function originOf(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw.trim()).origin;
  } catch {
    return null;
  }
}

/**
 * Builds a nonce-based CSP. Scripts: 'self' + per-request nonce, no 'unsafe-inline'.
 * 'unsafe-eval' is allowed only in development (React refresh needs it).
 * connect-src lists the origins the browser really talks to (API, DB storage uploads, R2).
 */
function buildCsp(nonce: string): string {
  const isDev = process.env.NODE_ENV !== 'production';
  const connect = new Set<string>([
    "'self'",
    'https://*.supabase.co',
    'https://*.supabase.in',
    'https://*.r2.cloudflarestorage.com',
    'https://fitness-media.spot-base.com',
  ]);
  for (const raw of [
    process.env.SUPABASE_URL,
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.NEXT_PUBLIC_R2_PUBLIC_URL,
  ]) {
    const origin = originOf(raw);
    if (origin) connect.add(origin);
  }
  if (isDev) {
    connect.add('ws:');
    connect.add('http://localhost:*');
  }

  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'${isDev ? " 'unsafe-eval'" : ''}`,
    // Mantine / framer-motion emit inline style attributes; style injection is far lower risk than script injection.
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: data: https:",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    `connect-src ${Array.from(connect).join(' ')}`,
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

/**
 * Edge middleware: blocks suspicious URL patterns, assigns a request id,
 * disables API caching and applies the nonce-based CSP.
 */
export function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const fullUrl = `${pathname}${search}`;

  // 1. חסימת ניסיונות Path Traversal או הזרקת סקריפטים בפרמטרים של ה-URL
  let decodedUrl = fullUrl;
  try {
    decodedUrl = decodeURIComponent(fullUrl);
  } catch {
    return NextResponse.json({ error: 'Malformed URL' }, { status: 400 });
  }

  if (
    decodedUrl.includes('..') ||
    /<script/i.test(decodedUrl) ||
    /javascript:/i.test(decodedUrl) ||
    /union\s+select/i.test(decodedUrl)
  ) {
    return NextResponse.json(
      { error: 'Blocked by Edge Security Filter' },
      { status: 403 }
    );
  }

  const headerReqId = request.headers.get('x-spot-request-id')?.trim();
  const requestId =
    headerReqId && /^[a-zA-Z0-9_-]{8,64}$/.test(headerReqId)
      ? headerReqId
      : crypto.randomUUID();
  const isApiRoute = pathname.startsWith('/api/');
  const isHtmlApiExport =
    pathname.startsWith('/api/export/') || pathname.startsWith('/api/admin/meals-export');

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-spot-request-id', requestId);

  let csp: string;
  if (isApiRoute && !isHtmlApiExport) {
    // Lean CSP for JSON/redirect API responses: avoids ~700B x 2 header FOT per poll
    csp = "default-src 'none'; frame-ancestors 'none'";
  } else {
    // Per-request nonce: only scripts carrying it may run (replaces 'unsafe-inline').
    const nonce = btoa(crypto.randomUUID());
    csp = buildCsp(nonce);
    requestHeaders.set('x-nonce', nonce);
    // Next.js reads the CSP from the request headers to stamp its own inline scripts with the nonce.
    requestHeaders.set('Content-Security-Policy', csp);
  }

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });
  response.headers.set('x-spot-request-id', requestId);

  // 2. מניעת שמירת מידע אישי ב-Cache עבור כל נתיבי ה-API
  if (isApiRoute) {
    response.headers.set(
      'Cache-Control',
      'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0'
    );
    response.headers.set('Pragma', 'no-cache');
    response.headers.set('Expires', '0');
  }

  // 3. Content-Security-Policy
  response.headers.set('Content-Security-Policy', csp);

  return response;
}

export const config = {
  // llms.txt and robots.txt are static public files: skipping it keeps agent polling from invoking the middleware.
  matcher: ['/((?!_next/static|_next/image|favicon.ico|llms.txt|robots.txt|downloads/).*)'],
};
