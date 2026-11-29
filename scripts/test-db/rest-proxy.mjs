#!/usr/bin/env node
/**
 * Tiny dev/test shim: supabase-js talks to `${SUPABASE_URL}/rest/v1/...`, but a bare PostgREST serves
 * at the root. This proxy strips the `/rest/v1` prefix and forwards to PostgREST.
 * Usage: node scripts/test-db/rest-proxy.mjs <listenPort> <postgrestPort>
 */
import http from 'node:http';

const [listenPort, upstreamPort] = process.argv.slice(2).map(Number);
if (!listenPort || !upstreamPort) {
  console.error('usage: rest-proxy.mjs <listenPort> <postgrestPort>');
  process.exit(1);
}

http
  .createServer((req, res) => {
    const path = (req.url || '/').replace(/^\/rest\/v1/, '') || '/';
    const up = http.request(
      { host: '127.0.0.1', port: upstreamPort, method: req.method, path, headers: { ...req.headers, host: `127.0.0.1:${upstreamPort}` } },
      (r) => {
        res.writeHead(r.statusCode || 502, r.headers);
        r.pipe(res);
      }
    );
    up.on('error', () => {
      res.writeHead(502);
      res.end('upstream error');
    });
    req.pipe(up);
  })
  .listen(listenPort, '127.0.0.1', () => console.log(`rest-proxy :${listenPort} -> postgrest :${upstreamPort}`));
