import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function readRepoFile(relPath) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

function walkTsFiles(dirRel) {
  const out = [];
  const rootAbs = path.join(REPO_ROOT, dirRel);
  const walk = (abs) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const full = path.join(abs, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
        walk(full);
      } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
        out.push(path.relative(REPO_ROOT, full).replace(/\\/g, '/'));
      }
    }
  };
  walk(rootAbs);
  return out;
}

describe('Architecture guards: prevent Supabase 57014 full-table scans & egress regressions', () => {
  const hotFilesBannedFromFullDbScan = [
    'src/app/api/auth/session/route.ts',
    'src/app/api/auth/heartbeat/route.ts',
    'src/app/api/food/custom/route.ts',
    'src/app/api/food/search/route.ts',
    'src/app/api/food/logged/route.ts',
    'src/app/api/profile/route.ts',
    'src/app/api/steps/sync/route.ts',
    'src/app/api/steps/history/route.ts',
    'src/app/api/push/register/route.ts',
    'src/app/api/push/send/route.ts',
    'src/app/api/ai/recommend-meal/route.ts',
    'src/app/api/admin/scrapers/route.ts',
    'src/app/api/admin/apk-release/route.ts',
    'src/app/api/export/trainee-meals/route.ts',
    'src/app/api/admin/meals-export/route.ts',
    'src/lib/mealExportServer.ts',
    'src/lib/coachAlertEngine.ts',
    'src/lib/traineeMealPushNotifier.ts',
    'src/app/api/chat/route.ts',
    'src/lib/chatPushNotifier.ts',
  ];

  for (const rel of hotFilesBannedFromFullDbScan) {
    it(`${rel} must never call getServerDbState() or updateServerDbState()`, () => {
      const code = stripComments(readRepoFile(rel));
      assert.equal(
        /\bgetServerDbState\s*\(/.test(code),
        false,
        `${rel} contains forbidden getServerDbState() call`
      );
      assert.equal(
        /\bupdateServerDbState\s*\(/.test(code),
        false,
        `${rel} contains forbidden updateServerDbState() call`
      );
    });
  }

  it('/api/food/logged lets the database build the list and never reads a whole trainee row', () => {
    const code = stripComments(readRepoFile('src/app/api/food/logged/route.ts'));
    for (const banned of ['getSingleTraineeFromServer', 'getSingleTraineeOutcomeFromServer', 'getServerDbState', 'loggedFoodRowsFromLogs']) {
      assert.equal(new RegExp(`\\b${banned}\\b`).test(code), false, `/api/food/logged must not use ${banned}`);
    }
    assert.ok(code.includes('getTraineeLoggedFoods('), 'expected getTraineeLoggedFoods (RPC) in /api/food/logged');
    const sb = stripComments(readRepoFile('src/lib/supabase.ts'));
    const fn = sb.slice(sb.indexOf('export async function loadTraineeLoggedFoodsFromSupabase'));
    const body = fn.slice(0, fn.indexOf('\nexport '));
    assert.ok(body.includes("rpc('get_trainee_logged_foods'"), 'logged foods must come from the cached RPC');
    assert.equal(/\.from\(\s*['"]trainees['"]/.test(body), false, 'loadTraineeLoggedFoodsFromSupabase must not select the trainees table');
  });

  it('agents search logged foods in the database (filtered RPC), never by loading the whole list per call', () => {
    const code = stripComments(readRepoFile('src/lib/mcpDiary.ts'));
    assert.equal(/\bgetTraineeLoggedFoods\s*\(/.test(code), false, 'search_food must not load the whole logged-food list per call');
    assert.ok(code.includes('searchTraineeLoggedFoodRows('), 'expected searchTraineeLoggedFoodRows in mcpDiary');
    const sb = stripComments(readRepoFile('src/lib/supabase.ts'));
    assert.ok(sb.includes("rpc('search_trainee_logged_foods'"), 'expected the search_trainee_logged_foods RPC');
    const sql = readRepoFile('supabase/migrations/20261218_trainee_logged_foods.sql');
    assert.ok(/trainee_logged_foods_cache/.test(sql) && /p_min_age_seconds/.test(sql), 'the logged-food list must be cached per trainee with a minimum rebuild age');
  });

  it('the app revalidates logged foods by content and gets deltas (FOT: a row write must not resend the list)', () => {
    const sql = readRepoFile('supabase/migrations/20261219_logged_foods_delta.sql');
    assert.ok(/spot_logged_rows_hash/.test(sql) && /out_stamp := c_content/.test(sql), 'the stamp must be a hash of the list content, not the row xmin');
    assert.ok(/'upsert'/.test(sql) && /'removed'/.test(sql) && /prev_rows/.test(sql), 'a changed list must be sent as a delta to the previous version');
    const client = stripComments(readRepoFile('src/lib/loggedFoodsClient.ts'));
    assert.ok(client.includes("qs.set('delta', '1')"), 'the client must ask for deltas');
  });

  it('coach-alerts only loads full db state inside save-preferences and never calls updateServerDbState()', () => {
    const code = stripComments(readRepoFile('src/app/api/push/coach-alerts/route.ts'));
    assert.equal(
      /\bupdateServerDbState\s*\(/.test(code),
      false,
      'coach-alerts must use updateServerMetaState() instead of updateServerDbState()'
    );
    const prefIdx = code.indexOf("op === 'save-preferences'");
    const firstFullGetIdx = code.indexOf('getServerDbState(');
    assert.ok(prefIdx > 0, 'expected save-preferences branch in coach-alerts');
    assert.ok(
      firstFullGetIdx === -1 || firstFullGetIdx > prefIdx,
      'getServerDbState() must not run before save-preferences in coach-alerts'
    );
  });

  it("no unbounded supabase.from('trainees').select('*') without .eq() or .in()", () => {
    for (const rel of walkTsFiles('src')) {
      const code = stripComments(readRepoFile(rel));
      const pattern = /\.from\(\s*['"]trainees['"]\s*\)\s*\.select\(\s*['"]\*['"]\s*\)/g;
      let match;
      while ((match = pattern.exec(code)) !== null) {
        const tail = code.slice(match.index, match.index + 200);
        assert.ok(
          /\.(eq|in)\(/.test(tail),
          `Unbounded trainees.select('*') detected in ${rel}: ${tail}`
        );
      }
    }
    const sbCode = stripComments(readRepoFile('src/lib/supabase.ts'));
    assert.ok(
      sbCode.includes('loadAllTraineesRowsBatchedFromSupabase'),
      'expected batched trainee loader in src/lib/supabase.ts'
    );
  });

  it('/api/data preserves windowed logs, conditional ?since=, and atomic trainee paths', () => {
    const code = stripComments(readRepoFile('src/app/api/data/route.ts'));
    assert.ok(code.includes('getTraineeSyncStampOnServer'));
    assert.ok(code.includes('getRosterSyncStampOnServer'));
    assert.ok(code.includes('sanitizeTraineeForRosterList'));
    assert.ok(code.includes('trimTraineeLogsToWindow'));

    // Ensure mergeLogsPreservingPendingAi keeps older server dates missing from partial client payload
    assert.ok(
      /if\s*\(\s*!clientDay\s*\)\s*\{\s*merged\[dateKey\]\s*=\s*serverDay/.test(code),
      'mergeLogsPreservingPendingAi must keep omitted historical server dates intact'
    );

    const postIdx = code.indexOf('async function handleDataPost');
    assert.ok(postIdx > 0);
    const getTraineeBlock = code.slice(0, postIdx);
    const traineeIfIdx = getTraineeBlock.indexOf("session.role === 'trainee'");
    const previewIdx = getTraineeBlock.indexOf('if (requestedTraineeId)');
    const rosterLoadIdx = getTraineeBlock.indexOf('getServerDbState(');
    assert.ok(
      traineeIfIdx < previewIdx && previewIdx < rosterLoadIdx,
      'GET /api/data must handle trainee sync and ?traineeId preview before roster getServerDbState()'
    );

    const postBlock = code.slice(postIdx);
    assert.equal(
      /\bgetServerDbState\s*\(/.test(postBlock),
      false,
      'handleDataPost must never call getServerDbState()'
    );
    assert.equal(
      /\bupdateServerDbState\s*\(/.test(postBlock),
      false,
      'handleDataPost must never call updateServerDbState()'
    );
    assert.ok(code.includes("action === 'patch-day-metrics'"));
    assert.ok(code.includes("action === 'upsert-meal-slot'"));
    assert.ok(
      code.includes('hasTraineeDbIdempotencyKey('),
      '/api/data must enforce persistent DB idempotency on granular offline retries'
    );
  });

  it('client HomePage keeps single-flight fetch, ?since=, windowDays=14, and 60s coach polling', () => {
    const code = stripComments(readRepoFile('src/app/page.tsx'));
    assert.ok(code.includes('inFlightDataFetchRef'));
    assert.ok(code.includes('lastSyncVersionRef'));
    assert.ok(code.includes('&windowDays=14'));
    assert.ok(code.includes("currentUser?.role === 'trainee' ? 30000 : 60000"));
    assert.ok(code.includes('applyPendingOutboxOverlayToTrainees('));
    assert.ok(code.includes('pruneOutboxItemsNotOwnedBy('));
  });

  it('analyze-meal uses lightweight backgroundJob auth and cancellation checks instead of SELECT *', () => {
    const routeCode = stripComments(readRepoFile('src/app/api/ai/analyze-meal/route.ts'));
    assert.ok(
      routeCode.includes('authorizeTraineeAiTargetOnServer('),
      'analyze-meal must authorize backgroundJob targets via authorizeTraineeAiTargetOnServer()'
    );
    assert.ok(
      routeCode.includes('getTraineePendingAiJobsOnServer('),
      'analyze-meal checkBgJobCancelled must read pending jobs via getTraineePendingAiJobsOnServer()'
    );
    assert.equal(
      /getSingleTraineeFromServer\(\s*backgroundJob\.traineeId\s*\)/.test(routeCode),
      false,
      'analyze-meal backgroundJob auth must not load full SELECT * trainee row'
    );

    const sbCode = stripComments(readRepoFile('src/lib/supabase.ts'));
    assert.ok(
      sbCode.includes('loadTraineeAccessStateFromSupabase'),
      'expected lightweight trainee access loader in src/lib/supabase.ts'
    );

    const dataRouteCode = stripComments(readRepoFile('src/app/api/data/route.ts'));
    assert.ok(
      dataRouteCode.includes('checkedRosterStamp'),
      '/api/data must reuse checkedRosterStamp instead of calling getRosterSyncStampOnServer twice'
    );

    const sanitizeCode = stripComments(readRepoFile('src/lib/traineeSanitize.ts'));
    assert.ok(
      sanitizeCode.includes('mergeHydratedTraineeFieldsForRoster'),
      'expected mergeHydratedTraineeFieldsForRoster in src/lib/traineeSanitize.ts'
    );
    assert.ok(
      sanitizeCode.includes('buildTraineeUpdateDeltaPayload') &&
        sanitizeCode.includes('extractGranularTraineeMutation'),
      'expected buildTraineeUpdateDeltaPayload and extractGranularTraineeMutation in src/lib/traineeSanitize.ts'
    );

    const pageCode = stripComments(readRepoFile('src/app/page.tsx'));
    assert.ok(
      pageCode.includes('extractGranularTraineeMutation('),
      'HomePage must send granular or delta trainee updates instead of full 5MB profiles'
    );
    assert.ok(
      pageCode.includes('trainee_save_failed'),
      'HomePage must emit rich trainee_save_failed telemetry on mutation errors'
    );
  });

  it('media proxy, CAS error propagation, push timeouts, and telemetry caps stay hardened', () => {
    const viewCode = stripComments(readRepoFile('src/app/api/media/view/route.ts'));
    assert.ok(viewCode.includes("Vary: 'Cookie'") || viewCode.includes("Vary', 'Cookie'"));
    assert.ok(viewCode.includes("'X-Content-Type-Options': 'nosniff'"));
    assert.ok(viewCode.includes("'Cross-Origin-Resource-Policy': 'same-origin'"));
    assert.ok(viewCode.includes("'Cache-Control': 'private, max-age=31536000, immutable'"));

    const mediaCode = stripComments(readRepoFile('src/lib/mediaServer.ts'));
    assert.ok(mediaCode.includes('detectSafeImageMimeFromBuffer('));
    assert.ok(mediaCode.includes("kind === 'custom_food' || kind === 'tool'"));
    assert.ok(mediaCode.includes('MAX_MEAL_MEDIA_BYTES = 3_500_000'));
    assert.ok(mediaCode.includes('getR2ObjectWithLimit('));

    const uploadClientCode = stripComments(readRepoFile('src/lib/mediaUploadClient.ts'));
    assert.ok(uploadClientCode.includes("uploadMode === 'r2-raw'"));
    assert.ok(uploadClientCode.includes("xhr.send(blob)"));

    const storeCode = stripComments(readRepoFile('src/lib/scrapers/scraperStore.ts'));
    assert.equal(/\bMAX_CATALOG_ITEMS\b/.test(storeCode), false);

    // the item builder (with its image checks) lives in a shared lib so the MCP tools use the same validation
    const customFoodCode = stripComments(readRepoFile('src/app/api/food/custom/route.ts') + '\n' + readRepoFile('src/lib/customFoodBuild.ts'));
    assert.ok(customFoodCode.includes('isOwnMediaViewUrl(') && customFoodCode.includes('extractMediaPathFromUrl'));

    const sbCode = stripComments(readRepoFile('src/lib/supabase.ts'));
    assert.ok(sbCode.includes("error.code === 'PGRST116'"));
    assert.ok(sbCode.includes('legacyCas'));

    const wpCode = stripComments(readRepoFile('src/lib/webPushServer.ts'));
    assert.ok(wpCode.includes('timeout: 11_000'));

    const trackerCode = stripComments(readRepoFile('src/lib/telemetry/clientTracker.ts'));
    assert.ok(trackerCode.includes('MAX_TELEMETRY_BATCH_CHARS'));
  });
});

describe('public agent guide (public/llms.txt) stays safe and truthful', () => {
  const guide = readRepoFile('public/llms.txt');

  it('names no environment variable used by the code', () => {
    const names = new Set();
    for (const rel of ['src', 'scripts']) {
      for (const file of walkTsFiles(rel)) {
        for (const m of readRepoFile(file).matchAll(/process\.env\.([A-Z][A-Z0-9_]+)/g)) names.add(m[1]);
      }
    }
    assert.ok(names.size >= 20, 'env var discovery broke: found ' + names.size);
    const leaked = [...names].filter((n) => new RegExp(`\\b${n}\\b`).test(guide));
    assert.deepEqual(leaked, []);
  });

  it('mentions only the public MCP route among /api paths and no admin, coach or cron routes', () => {
    const apiPaths = [...guide.matchAll(/\/api\/[A-Za-z0-9_\-/]*/g)].map((m) => m[0].replace(/\/$/, ''));
    assert.deepEqual([...new Set(apiPaths)], ['/api/mcp']);
    assert.ok(!/\/(admin|coach|cron)\b/i.test(guide), 'admin/coach/cron route mentioned');
  });

  it('contains no secrets, keys, internal hosts, IPs or infrastructure names', () => {
    const forbidden = [
      /service[_ -]?role/i,
      /supabase/i,
      /hetzner|coolify|vercel|codemagic|cloudflare|\bR2\b|minio/i,
      /HETZNER_INFRA_GUIDE/i,
      /\.env\b/i,
      /AIza[0-9A-Za-z_-]{20,}/,
      /\beyJ[A-Za-z0-9_-]{10,}\./, // JWT
      /\bsk-[A-Za-z0-9]{16,}/,
      /Bearer\s+(?!<token>)[A-Za-z0-9._~+/=-]{16,}/,
      /\b(?:\d{1,3}\.){3}\d{1,3}\b/, // IPv4
      /\blocalhost\b|\b127\.0\.0\.1\b|\.internal\b|\.local\b/i,
      /password\s*[:=]\s*\S+/i,
    ];
    const hits = forbidden.filter((re) => re.test(guide)).map(String);
    assert.deepEqual(hits, []);
  });

  it('links only to the public site host', () => {
    const hosts = [...guide.matchAll(/https?:\/\/([^/\s)]+)/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(hosts)], ['fitness.spot-base.com']);
  });

  it('documents only markers that exist in the code', () => {
    const region = readRepoFile('src/components/AgentStatusRegion.tsx');
    assert.ok(region.includes('id="agent-status"') && region.includes('data-agent-state') && region.includes('data-agent-pending'));
    const drawer = readRepoFile('src/components/AddMealDrawer.tsx');
    for (const action of ['meal.analyze.text', 'meal.analyze.photo', 'meal.save']) {
      assert.ok(guide.includes(action), action + ' missing from guide');
      assert.ok(drawer.includes(`data-agent-action="${action}"`), action + ' missing from code');
    }
    const statusText = readRepoFile('src/lib/agentStatus.ts');
    for (const he of ['שומר…', 'נשמר', 'השמירה נכשלה']) {
      assert.ok(statusText.includes(he) && guide.includes(he), he);
    }
  });

  it('is discoverable: layout link, status region pointer and robots.txt agree and leak nothing', () => {
    assert.ok(readRepoFile('src/app/layout.tsx').includes("'text/plain': '/llms.txt'"));
    assert.ok(readRepoFile('src/components/AgentStatusRegion.tsx').includes('data-agent-guide="/llms.txt"'));
    const robots = readRepoFile('public/robots.txt');
    assert.ok(robots.includes('https://fitness.spot-base.com/llms.txt'));
    assert.ok(!/^\s*Disallow:\s*\S/m.test(robots), 'robots.txt must stay behaviour-neutral (no Disallow rules)');
    assert.ok(!/\/(api|admin|coach|cron)\b/i.test(robots), 'robots.txt must not name internal routes');
    const hosts = [...robots.matchAll(/https?:\/\/([^/\s)]+)/g)].map((m) => m[1]);
    assert.deepEqual([...new Set(hosts)], ['fitness.spot-base.com']);
    const mw = readRepoFile('src/middleware.ts');
    assert.ok(mw.includes('llms.txt') && mw.includes('robots.txt'));
  });

  it('keeps MCP limits in the guide equal to the code', () => {
    const water = readRepoFile('src/lib/mcpWater.ts');
    const num = (name) => Number(new RegExp(`${name} = (\\d+)`).exec(water)[1]);
    assert.ok(guide.includes(`${num('WATER_MIN_ML')} to ${num('WATER_MAX_ML_PER_CALL')} millilitres`));
    assert.ok(guide.includes(`1 cup = ${num('WATER_CUP_ML')} ml`));
    assert.ok(guide.includes(`Maximum ${num('WATER_MAX_CUPS_PER_DAY')} cups`) || guide.includes(`${num('WATER_MAX_CUPS_PER_DAY')} cups`));
  });
});

describe('Architecture guards: one definition of the default workout types', () => {
  it('spells the default list only in src/lib/workoutTypes.ts (UI, server and MCP import it)', () => {
    const offenders = walkTsFiles('src').filter((f) => f !== 'src/lib/workoutTypes.ts').filter((f) => readRepoFile(f).includes('אימון כוח A'));
    assert.deepEqual(offenders, [], `Import DEFAULT_WORKOUT_TYPES / allowedWorkoutTypes instead of copying the list: ${offenders.join(', ')}`);
  });
  it('creates workout type ids only in src/lib/workoutTypes.ts (the server owns them; nothing else may invent or default them)', () => {
    const offenders = walkTsFiles('src')
      .filter((f) => f !== 'src/lib/workoutTypes.ts' && !f.includes('__tests__'))
      .filter((f) => /['"`]wt_|strength_a|['"`]full_body['"`]/.test(stripComments(readRepoFile(f))));
    assert.deepEqual(offenders, [], `Use catalogFor / mergeWorkoutCatalog / stampWorkoutLog: ${offenders.join(', ')}`);
  });
  it('keeps the item size limits in src/lib/itemLimits.ts only (no 3000 / 5000 / 50000 g literals next to grams or serving units)', () => {
    const offenders = walkTsFiles('src')
      .filter((f) => f !== 'src/lib/itemLimits.ts' && !f.includes('__tests__') && !f.includes('/scrapers/'))
      .filter((f) => /(grams|Grams|GRAMS|gramsNum|UNIT_MAX_G|unitGrams)[^\n;]{0,60}\b(3000|5000|50000|50_000)\b/.test(stripComments(readRepoFile(f))));
    assert.deepEqual(offenders, [], `Import MAX_ITEM_GRAMS / MAX_UNIT_GRAMS from src/lib/itemLimits.ts: ${offenders.join(', ')}`);
  });
  it('AI meal routes never load the whole trainee (diary included): only the days they use', () => {
    for (const rel of ['src/app/api/ai/analyze-meal/route.ts', 'src/lib/mcpAi.ts']) {
      const code = stripComments(readRepoFile(rel));
      assert.equal(
        /\bgetSingleTraineeFromServer\s*\(/.test(code),
        false,
        `${rel}: use getSingleTraineeWindowFromServer (loadTraineeForAi / loadForRead with a day window)`
      );
    }
  });
  it('the windowed /api/data sync sends lite meal histories, and every trainee write restores the full events', () => {
    const route = stripComments(readRepoFile('src/app/api/data/route.ts'));
    assert.ok(/clientProfile\s*=\s*liteTraineeHistories\(clientProfile\)/.test(route), 'trainee sync: liteTraineeHistories(clientProfile)');
    assert.ok(/liteTraineeHistories\(sanitizeTraineeForClient\(singleTrainee\)\)/.test(route), 'coach preview: lite histories');
    assert.ok(/searchParams\.get\('mealHistory'\)/.test(route), 'one-meal full history endpoint');
    // month range and single-day loads send days too: same lite histories
    assert.ok((route.match(/liteLogs\(/g) || []).length >= 2, 'month range + dayOnly use liteLogs');
    const store = stripComments(readRepoFile('src/lib/serverStore.ts'));
    // Without this a client saving back what the sync gave it would replace snapshots / explanations with lite copies.
    assert.ok((store.match(/rehydrateLiteHistories\(/g) || []).length >= 3, 'updateTraineeAtomic (both stores) + persistUpdatedStateDiff rehydrate');
    // a trainee save omits unchanged history / photoStore: only this step keeps them (and the photos of past versions)
    assert.ok((store.match(/sealMealHistories\(/g) || []).length >= 3, 'the same three write points complete the meal versions');
  });
  it('keeps the default activity targets in src/lib/activityDefaults.ts only', () => {
    const offenders = walkTsFiles('src').filter((f) => f !== 'src/lib/activityDefaults.ts').filter((f) => /cardioTargetMinutes:\s*35/.test(stripComments(readRepoFile(f))));
    assert.deepEqual(offenders, [], `Use defaultActivityTargets(): ${offenders.join(', ')}`);
  });
});

describe('Architecture guards: React hook order', () => {
  it('TraineeMobileView calls no hook after its onboarding early return (that crashed the page when onboarding finished)', () => {
    const code = stripComments(readRepoFile('src/components/TraineeMobileView.tsx'));
    const start = code.indexOf('export function TraineeMobileView');
    const ret = code.indexOf('<TraineeOnboardingWizard', start);
    assert.ok(start >= 0 && ret > start, 'component or onboarding return not found');
    // top-level statements of the component body are indented by exactly two spaces
    const after = code.slice(ret).split('\n').filter((l) => /^ {2}(const|let|var)?[^\n]*\buse[A-Z]\w*\(/.test(l) && !/^ {3}/.test(l));
    assert.deepEqual(after, [], 'Move these hooks above the onboarding early return');
  });
});
