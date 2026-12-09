import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';

// The guard only acts in production with a client build id, both read at import time.
(process.env as Record<string, string>).NODE_ENV = 'production';
process.env.NEXT_PUBLIC_WEB_BUILD_ID = 'build-old';

class MemoryStorage {
  private m = new Map<string, string>();
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
  clear() { this.m.clear(); }
}

const storage = new MemoryStorage();
const navigations: string[] = [];
(globalThis as Record<string, unknown>).window = {
  sessionStorage: storage,
  location: {
    href: 'https://app.test/?x=1',
    replace: (u: string) => navigations.push(u),
    reload: () => navigations.push('reload'),
  },
  navigator: {},
};
// Node 22 already defines a global navigator (no serviceWorker), which is all the guard needs.

type Guard = typeof import('../webVersionGuard');
let g: Guard;

describe('web version guard: one automatic refresh per build per app opening', () => {
  before(async () => {
    g = await import('../webVersionGuard');
  });

  it('refreshes once for a new build, then refuses for that build in the same opening', async () => {
    assert.equal(g.canAutoHardRefresh('build-new'), true);
    assert.equal(await g.performHardRefresh('build-new'), true);
    assert.equal(navigations.length, 1);
    assert.match(navigations[0], /_sv=build-new/);
    // The reload keeps sessionStorage. A fresh module instance is what the reloaded page sees;
    // the persisted record alone must block the second automatic refresh, with no time window.
    assert.equal(g.canAutoHardRefresh('build-new'), false);
  });

  it('a different later build may refresh once again', () => {
    assert.equal(g.canAutoHardRefresh('build-newer'), true);
  });

  it('no refresh when the server runs the same build', () => {
    assert.equal(g.canAutoHardRefresh('build-old'), false);
  });

  it('refuses automatic refresh when sessionStorage cannot be used (no way to stop a loop)', () => {
    const w = (globalThis as unknown as { window: { sessionStorage: unknown } }).window;
    const saved = w.sessionStorage;
    w.sessionStorage = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); } };
    try {
      assert.equal(g.canAutoHardRefresh('build-other'), false);
    } finally {
      w.sessionStorage = saved;
    }
  });
});
