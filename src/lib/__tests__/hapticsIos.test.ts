import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Minimal browser stubs; must exist before haptics.ts is imported/used.
let clicks = 0;
let vibrates = 0;
const children: unknown[] = [];
const g = globalThis as Record<string, unknown>;
const timers: Array<() => void> = [];
g.window = {
  localStorage: { getItem: () => null },
  setTimeout: (fn: () => void) => { timers.push(fn); return 0; },
};
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', maxTouchPoints: 5, vibrate: () => { vibrates++; return true; } } });
g.document = {
  body: { appendChild: (c: unknown) => { children.push(c); } },
  createElement: (tag: string) => {
    const el: Record<string, unknown> = { tag, style: {}, isConnected: true, attrs: {} as Record<string, string> };
    el.setAttribute = (k: string, v: string) => { (el.attrs as Record<string, string>)[k] = v; };
    el.appendChild = () => {};
    el.click = () => { clicks++; };
    return el;
  },
};

describe('iOS haptics via hidden switch', () => {
  it('toggles one hidden, aria-hidden switch and never uses navigator.vibrate', async () => {
    const { haptic } = await import('../haptics');
    haptic('light');
    assert.equal(clicks, 1);
    assert.equal(children.length, 1);
    assert.equal(vibrates, 0);
    const label = children[0] as { attrs: Record<string, string>; style: { cssText?: string } };
    assert.equal(label.attrs['aria-hidden'], 'true');
    assert.match(String(label.style.cssText), /pointer-events:none/);
  });

  it('drops taps closer than the minimum gap and schedules multi-tap patterns', async () => {
    const { haptic } = await import('../haptics');
    const before = clicks;
    haptic('light'); // immediately after the previous tap -> throttled
    assert.equal(clicks, before);
    timers.length = 0;
    await new Promise((r) => setTimeout(r, 40));
    haptic('success');
    assert.equal(clicks, before + 1, 'first tap is immediate');
    assert.equal(timers.length, 1, 'second tap is scheduled');
    assert.equal(children.length, 1, 'the switch element is reused');
  });
});
