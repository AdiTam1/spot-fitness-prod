import { normalizePendingAiJobs } from '@/lib/aiJobs';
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

const isKey = (k: string) =>
  /^(L:\d{4}-\d{2}-\d{2}|T:[A-Za-z0-9_]{1,60}|@[A-Za-z0-9_]{1,60}|[RV]:[0-9a-z]{8}|P:(meta|old|\d{4}-\d{2}-\d{2}))$/.test(k);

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


// ───────────── coach / admin roster ─────────────
//
//   `R:<idh>`   one roster trainee (the whole slim entry); idh = 8 chars of the id's hash, so the header stays short
//               its hash is of the ROW VERSION, so the server knows it is unchanged without loading the row
//   `V:<idh>`   the row version of the previewed trainee; when claimed, its `P:` sections are not even computed
//   `P:meta`    the previewed trainee (sent in full) without its logs, at its place in the roster order
//   `P:<date>`  one of its days within the last ROSTER_RECENT_DAYS
//   `P:old`     all its older days together (they rarely change)
//   `@<key>`    one shared list of the answer (templates, groups, foods...)

export const ROSTER_RECENT_DAYS = 21;
/** The client claims sections only while its manifest stays under this size (unclaimed sections are simply sent). */
export const CLIENT_MANIFEST_BUDGET_BYTES = 6000;

export const idHash = (id: string) => sectionHash(id).slice(0, 8);

/** Days before this date go together into `P:old`; the answer carries it so the client knows which days those are. */
export function rosterOldBefore(todayIso: string): string {
  const d = new Date(`${todayIso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return '0000-00-00';
  d.setUTCDate(d.getUTCDate() - ROSTER_RECENT_DAYS);
  return d.toISOString().slice(0, 10);
}

/** Null when two roster ids share a short hash (the caller then answers in full). */
export function rosterSyncSections(
  trainees: TraineeProfile[],
  previewTraineeId: string,
  shared: Record<string, unknown>,
  oldBefore: string
): Map<string, unknown> | null {
  const out = new Map<string, unknown>();
  const cutoff = oldBefore;
  for (const t of trainees) {
    if (!t || !t.id) continue;
    if (!(previewTraineeId && t.id === previewTraineeId) && out.has(`R:${idHash(t.id)}`)) return null;
    if (previewTraineeId && t.id === previewTraineeId) {
      const { logs, ...meta } = t;
      out.set('P:meta', meta);
      const older: Record<string, unknown> = {};
      for (const [date, day] of Object.entries(logs || {})) {
        if (day === undefined) continue;
        if (date >= cutoff) out.set(`P:${date}`, day);
        else older[date] = day;
      }
      if (Object.keys(older).length > 0) out.set('P:old', older);
    } else {
      out.set(`R:${idHash(t.id)}`, t);
    }
  }
  for (const [key, value] of Object.entries(shared)) {
    if (value !== undefined) out.set(`@${key}`, value);
  }
  return out;
}

/**
 * Hash of a roster row as sent: its stored version, plus what else shapes the entry (the build that shapes it, and
 * for the opened trainee the day, by which its sections are cut).
 */
export const rosterRowHash = (version: string, dayIso: string, buildId: string) =>
  sectionHash(['row', version, dayIso, buildId]);

/**
 * The client keeps, per section, the hash and the value of its last answer. A hash stands for one content (of the
 * section, or of the row version it was made from), so a section whose hash the server still has can be rebuilt from
 * that value — whatever the client did to its own state since (local edits reach the server through POSTs, never
 * through this rebuild). What moves without a new row version is `lastSeenAt` (sent apart) and job timeouts (local).
 */
export type RosterMemo = Map<string, { hash: string; value: unknown }>;

/** The roster scope is constant: a preview switch only changes some of the sections. */
export const ROSTER_SCOPE = 'r2';

export function rosterMemoFromAnswer(
  sectionHashes: Record<string, string>,
  trainees: TraineeProfile[],
  previewTraineeId: string,
  shared: Record<string, unknown>,
  oldBefore: string
): RosterMemo {
  const memo: RosterMemo = new Map();
  const sections = rosterSyncSections(trainees, previewTraineeId, shared, oldBefore);
  if (!sections) return memo;
  for (const [k, hash] of Object.entries(sectionHashes)) {
    if (sections.has(k)) memo.set(k, { hash, value: sections.get(k) });
    else if (k.startsWith('V:')) memo.set(k, { hash, value: true });
  }
  return memo;
}

/** The hashes to claim, within the header budget (unclaimed sections are simply sent). */
export function rosterClaimableHashes(memo: RosterMemo, budgetBytes = CLIENT_MANIFEST_BUDGET_BYTES): Record<string, string> {
  const out: Record<string, string> = {};
  let size = 0;
  for (const [k, m] of memo) {
    size += k.length + m.hash.length + 2;
    if (size > budgetBytes) break;
    out[k] = m.hash;
  }
  return out;
}

/**
 * Rebuilds the full roster answer: trainees in the server's order, the previewed trainee from its meta and days,
 * and the shared lists. Null = a needed section is missing; ask again for a full answer.
 */
export function rebuildRosterFromPartial(
  answer: PartialSyncAnswer & { lastSeen?: Record<string, string> },
  memo: RosterMemo
): { trainees: TraineeProfile[]; shared: Record<string, unknown>; sectionHashes: Record<string, string> } | null {
  // an unchanged preview is named by its row version alone: its sections are the ones held
  const sectionHashes: Record<string, string> = {};
  const previewSent = Object.prototype.hasOwnProperty.call(answer.sectionHashes, 'P:meta');
  for (const [k, hash] of Object.entries(answer.sectionHashes)) {
    sectionHashes[k] = hash;
    if (k.startsWith('V:') && !previewSent) {
      if (memo.get(k)?.hash !== hash || !memo.has('P:meta')) return null;
      for (const [pk, m] of memo) if (pk.startsWith('P:')) sectionHashes[pk] = m.hash;
    }
  }
  const refresh = (t: TraineeProfile): TraineeProfile => {
    const seen = answer.lastSeen?.[idHash(t.id)];
    const newer = seen && !(t.lastSeenAt && Date.parse(t.lastSeenAt) >= Date.parse(seen)) ? seen : undefined;
    const jobs = normalizePendingAiJobs(t.pendingAiJobs);
    if (!newer && !jobs.changed) return t;
    return { ...t, ...(newer ? { lastSeenAt: newer } : {}), ...(jobs.changed ? { pendingAiJobs: jobs.jobs } : {}) };
  };
  const has = (k: string) => Object.prototype.hasOwnProperty.call(answer.changed, k);
  const value = (k: string): unknown => {
    if (has(k)) return answer.changed[k];
    const m = memo.get(k);
    return m && m.hash === sectionHashes[k] ? m.value : undefined;
  };
  const keys = Object.keys(sectionHashes);
  const out: TraineeProfile[] = [];
  const shared: Record<string, unknown> = {};
  for (const k of keys) {
    if (k.startsWith('R:')) {
      const t = value(k);
      if (t === undefined) return null;
      out.push(refresh(t as TraineeProfile));
    } else if (k === 'P:meta') {
      const meta = value(k);
      if (meta === undefined) return null;
      const logs: Record<string, unknown> = {};
      for (const dk of keys) {
        if (!dk.startsWith('P:') || dk === 'P:meta') continue;
        const v = value(dk);
        if (v === undefined) return null;
        if (dk === 'P:old') Object.assign(logs, v as Record<string, unknown>);
        else logs[dk.slice(2)] = v;
      }
      out.push(refresh({ ...(meta as TraineeProfile), logs: logs as TraineeProfile['logs'] }));
    } else if (k.startsWith('@')) {
      const v = value(k);
      if (v === undefined) return null;
      shared[k.slice(1)] = v;
    }
  }
  return { trainees: out, shared, sectionHashes };
}
