#!/usr/bin/env bash
# Starts PostgREST (+ the /rest/v1 prefix shim) in front of the disposable test database and prints
# the environment variables needed by src/lib/__tests__/supabaseIntegration.test.ts.
#
# Usage: POSTGREST_BIN=/path/to/postgrest PGHOST=/tmp PGPORT=54329 PGUSER=postgres \
#          scripts/test-db/start-rest.sh [dbname] [proxyPort] [postgrestPort]
# Then:  eval "$(... | grep '^export')"  and run  npm run test:unit
# Stop:  kill $(cat "$OUT/pids")   (OUT is printed)
set -eu
DB="${1:-spot_test}"; PROXY_PORT="${2:-3011}"; PGRST_PORT="${3:-3010}"
case "$DB" in *test*) ;; *) echo "refusing: database name must contain 'test'" >&2; exit 1;; esac
: "${POSTGREST_BIN:?set POSTGREST_BIN to a PostgREST >= 12 binary (https://github.com/PostgREST/postgrest/releases)}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# Each run generates a NEW JWT secret. A leftover PostgREST/proxy from an earlier run would keep the
# old secret and reject the new keys (401 JWSInvalidSignature), so refuse to start next to one.
for port in "$PGRST_PORT" "$PROXY_PORT"; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
    echo "port $port is already in use: stop the previous stack first (kill \$(cat <previous dir>/pids))" >&2
    exit 1
  fi
done
OUT="$(mktemp -d)"
SECRET="test-jwt-secret-$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"

psql -q -d "$DB" -c "grant anon, authenticated, service_role to authenticator"
jwt() { SECRET="$SECRET" ROLE="$1" node -e "
const c=require('crypto'),b=o=>Buffer.from(JSON.stringify(o)).toString('base64url');
const h=b({alg:'HS256',typ:'JWT'}),p=b({role:process.env.ROLE,iss:'supabase-test',exp:4102444800});
console.log(h+'.'+p+'.'+c.createHmac('sha256',process.env.SECRET).update(h+'.'+p).digest('base64url'))"; }

cat > "$OUT/pgrst.conf" <<CONF
db-uri = "postgres://authenticator@/$DB?host=${PGHOST:-/tmp}&port=${PGPORT:-5432}"
db-schemas = "public"
db-anon-role = "anon"
db-extra-search-path = "public,extensions"
jwt-secret = "$SECRET"
server-host = "127.0.0.1"
server-port = $PGRST_PORT
CONF
"$POSTGREST_BIN" "$OUT/pgrst.conf" > "$OUT/postgrest.log" 2>&1 & echo $! > "$OUT/pids"
node "$ROOT/scripts/test-db/rest-proxy.mjs" "$PROXY_PORT" "$PGRST_PORT" > "$OUT/proxy.log" 2>&1 & echo $! >> "$OUT/pids"
sleep 3
echo "# logs and pids in $OUT"
echo "export SPOT_TEST_SUPABASE_URL=http://127.0.0.1:$PROXY_PORT"
echo "export SPOT_TEST_SERVICE_KEY=$(jwt service_role)"
echo "export SPOT_TEST_ANON_KEY=$(jwt anon)"
