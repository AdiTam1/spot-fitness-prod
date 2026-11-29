// Maps "@/x" to the compiled build-test/x (used only by scripts/run-unit-tests.mjs).
const Module = require('node:module');
const path = require('node:path');
const root = process.env.SPOT_UNIT_TEST_ROOT;
const orig = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (root && typeof request === 'string' && request.startsWith('@/')) {
    return orig.call(this, path.join(root, request.slice(2)), parent, isMain, options);
  }
  return orig.call(this, request, parent, isMain, options);
};
