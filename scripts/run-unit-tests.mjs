#!/usr/bin/env node
/**
 * Compiles src/lib/__tests__/*.test.ts (tsconfig.test.json -> build-test/) and runs them with node:test.
 * `@/…` imports are resolved to build-test via scripts/unit-test-alias.cjs.
 *
 * Usage: npm run test:unit [-- --test-name-pattern="shufersal"]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(ROOT, 'build-test');
fs.rmSync(outDir, { recursive: true, force: true });

const tsc = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
execFileSync(tsc, ['-p', 'tsconfig.test.json'], {
  cwd: ROOT,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

const testsDir = path.join(outDir, 'lib', '__tests__');
const files = fs
  .readdirSync(testsDir)
  .filter((f) => f.endsWith('.test.js'))
  .map((f) => path.join(testsDir, f));

const res = spawnSync(
  process.execPath,
  ['--require', path.join(ROOT, 'scripts', 'unit-test-alias.cjs'), '--test', ...process.argv.slice(2), ...files],
  { cwd: ROOT, stdio: 'inherit', env: { ...process.env, SPOT_UNIT_TEST_ROOT: outDir } }
);
process.exit(res.status ?? 1);
