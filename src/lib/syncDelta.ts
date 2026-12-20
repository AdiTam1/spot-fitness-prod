import type { TraineeProfile } from '@/types/nutrition';

/**
 * Trainee self-sync by sections (GAPS H60, Vercel Fast Origin Transfer).
 *
 * After any write the stamp of the trainee row changes, so the next `/api/data` poll used to download the whole
 * windowed profile again (14 days of logs, every saved meal, the shared food lists...). Now the answer is cut into
 * sections, each with a short content hash:
 *   `L:<date>`  one day of the window
 *   `T:<key>`   one top-level field of the trainee (everything but `logs`)
 *   `@<key>`    one shared list of the answer (global foods, quick chips...)
 * The client sends back, in a request header, the hashes of the sections it still holds UNCHANGED since the server
 * sent them (it checks object identity, so a section it edited locally is never claimed). The server answers with only
 * the sections whose hash differs or that the client did not claim. Anything unexpected falls back to a full answer;
 * a client that sends no header gets exactly the old answer.
 *
 * Isomorphic (no node APIs): the server hashes, the client only stores and echoes hashes.
 */

export const SYNC_MANIFEST_HEADER = 'x-spot-sync-manifest';
/** Bumped when the section keys or the hash change: an old manifest then simply gets a full answer. */
export const SYNC_MANIFEST_VERSION = 'v1';
/** The header is ignored past this size (a 30-day window is ~45 sections, ~1.2 KB). */
export const MAX_SYNC_MANIFEST_BYTES = 8192;

const SEP = '.';
const KV = '~';

/** FNV-1a over the JSON text, two lanes of 32 bits -> 12 base36 chars. Not cryptographic: a change detector. */
export function sectionHash(value: unknown): string {
  const s = JSON.stringify(value) ?? 'u';
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x01000197) ^ (h2 >>> 15);
  }
  return (h1 >>> 0).toString(36).padStart(7, '0') + (h2 >>> 0).toString(36).padStart(7, '0').slice(0, 5);
}

const isKey = (k: string) => /^(L:\d{4}-\d{2}-\d{2}|T:[A-Za-z0-9_]{1,60}|@[A-Za-z0-9_]{1,60})$/.test(k);

/** The sections of one trainee answer: every window day, every other top-level field, the shared lists. */
export function traineeSyncSections(
  profile: TraineeProfile,
  extras: Record<string, unknown>
): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [key, value] of Object.entries(profile as unknown as Record<string, unknown>)) {
    if (key === 'logs' || value === undefined) continue;
    out.set(`T:${key}`, value);
  }
  for (const [date, day] of Object.entries(profile.logs || {})) {
    if (day !== undefined) out.set(`L:${date}`, day);
  }
  for (const [key, value] of Object.entries(extras)) {
    if (value !== undefined) out.set(`@${key}`, value);
  }
  return out;
}

export function hashSections(sections: Map<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of sections) out[k] = sectionHash(v);
  return out;
}

/** `v1|w14|L:2026-12-20~abc.T:savedMeals~def` */
export function encodeSyncManifest(windowScope: string, hashes: Record<string, string>): string {
  const body = Object.entries(hashes)
    .filter(([k, h]) => isKey(k) && /^[0-9a-z]{6,16}$/.test(h))
    .map(([k, h]) => `${k}${KV}${h}`)
    .join(SEP);
  return `${SYNC_MANIFEST_VERSION}|${windowScope}|${body}`;
}

export function parseSyncManifest(
  raw: string | null | undefined
): { windowScope: string; hashes: Map<string, string> } | null {
  if (!raw || raw.length > MAX_SYNC_MANIFEST_BYTES) return null;
  const parts = raw.split('|');
  if (parts.length !== 3 || parts[0] !== SYNC_MANIFEST_VERSION) return null;
  const windowScope = parts[1];
  if (!/^[A-Za-z0-9:_-]{1,40}$/.test(windowScope)) return null;
  const hashes = new Map<string, string>();
  if (parts[2]) {
    for (const pair of parts[2].split(SEP)) {
      const at = pair.lastIndexOf(KV);
      if (at <= 0) return null;
      const k = pair.slice(0, at);
      const h = pair.slice(at + 1);
      if (!isKey(k) || !/^[0-9a-z]{6,16}$/.test(h)) return null;
      hashes.set(k, h);
    }
  }
  return { windowScope, hashes };
}

/** The sections the client lacks: hash differs, or not claimed in its manifest. */
export function diffSections(
  sections: Map<string, unknown>,
  hashes: Record<string, string>,
  claimed: Map<string, string>
): Record<string, unknown> {
  const changed: Record<string, unknown> = {};
  for (const [k, v] of sections) {
    if (claimed.get(k) !== hashes[k]) changed[k] = v;
  }
  return changed;
}

// ───────────── client side ─────────────

/** What the client keeps per section after applying an answer: the server's hash and the object it then held. */
export type SyncSectionMemo = Map<string, { hash: string; ref: unknown }>;

/** The local value a section key stands for (`@` keys live in other state and are passed in). */
export function localSectionValue(self: TraineeProfile | undefined, key: string, extras: Record<string, unknown>): unknown {
  if (key.startsWith('L:')) return self?.logs?.[key.slice(2)];
  if (key.startsWith('T:')) return self ? (self as unknown as Record<string, unknown>)[key.slice(2)] : undefined;
  if (key.startsWith('@')) return extras[key.slice(1)];
  return undefined;
}

/** The hashes the client may claim: only sections whose local object is still the one it recorded. */
export function claimableHashes(
  memo: SyncSectionMemo,
  self: TraineeProfile | undefined,
  extras: Record<string, unknown>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, m] of memo) {
    const local = localSectionValue(self, k, extras);
    if (local !== undefined && local === m.ref) out[k] = m.hash;
  }
  return out;
}

export interface PartialSyncAnswer {
  partial: true;
  sectionHashes: Record<string, string>;
  changed: Record<string, unknown>;
}

/**
 * Rebuilds the full trainee and shared lists of a partial answer: a changed section from the answer, an unchanged one
 * from the local state (the client claimed it, so it is the object it recorded). Returns null when a section it needs
 * is missing locally, so the caller asks again for a full answer.
 */
export function rebuildFromPartial(
  answer: PartialSyncAnswer,
  self: TraineeProfile | undefined,
  extras: Record<string, unknown>
): { trainee: TraineeProfile; extras: Record<string, unknown> } | null {
  if (!self) return null;
  const top: Record<string, unknown> = {};
  const logs: Record<string, unknown> = {};
  const outExtras: Record<string, unknown> = {};
  for (const k of Object.keys(answer.sectionHashes)) {
    const has = Object.prototype.hasOwnProperty.call(answer.changed, k);
    const value = has ? answer.changed[k] : localSectionValue(self, k, extras);
    if (value === undefined) return null;
    if (k.startsWith('L:')) logs[k.slice(2)] = value;
    else if (k.startsWith('T:')) top[k.slice(2)] = value;
    else if (k.startsWith('@')) outExtras[k.slice(1)] = value;
  }
  return { trainee: { ...(top as unknown as TraineeProfile), logs: logs as TraineeProfile['logs'] }, extras: outExtras };
}

/** After an answer was applied: remember, per section, the server's hash and the local object that now stands for it. */
export function memoAfterApply(
  hashes: Record<string, string>,
  self: TraineeProfile | undefined,
  extras: Record<string, unknown>
): SyncSectionMemo {
  const memo: SyncSectionMemo = new Map();
  for (const [k, hash] of Object.entries(hashes)) {
    const ref = localSectionValue(self, k, extras);
    if (ref !== undefined) memo.set(k, { hash, ref });
  }
  return memo;
}
