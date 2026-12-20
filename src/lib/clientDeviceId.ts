/**
 * A random id for this install (browser profile / app WebView), kept in localStorage. The server stamps it on the
 * meal-history events this install writes, so a save from one device can tell that the SAME user changed the meal
 * on another device (or through an agent) after this one last synced. Not an identity or a secret: it never leaves
 * the user's own data and has no meaning across users.
 * Tabs of one browser share it on purpose (they share the offline outbox too).
 */
const STORAGE_KEY = 'spot_device_id_v1';
let memoryId = '';

function randomId(): string {
  const c = typeof globalThis !== 'undefined' ? (globalThis as { crypto?: Crypto }).crypto : undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID().replace(/-/g, '');
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}`;
}

export function getClientDeviceId(): string {
  if (memoryId) return memoryId;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const stored = window.localStorage.getItem(STORAGE_KEY) || '';
      if (/^[A-Za-z0-9_-]{8,64}$/.test(stored)) {
        memoryId = stored;
        return memoryId;
      }
      memoryId = randomId();
      window.localStorage.setItem(STORAGE_KEY, memoryId);
      return memoryId;
    }
  } catch {
    // storage blocked (private mode): an id for this page load only
  }
  memoryId = memoryId || randomId();
  return memoryId;
}
