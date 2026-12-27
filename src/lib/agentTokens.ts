/**
 * Personal agent tokens (MCP stage 1).
 *
 * A trainee creates a named token per agent (Claude, Instinct, ...). Only sha256(secret) is stored, inside the
 * trainee's own profile meta (`agentTokens`), so there is no new table and the existing CAS store applies.
 * Token format: `spot_pat_<base64url(traineeId)>.<43 chars base64url secret>`; the id prefix makes lookup a single
 * trainee read (no cross-trainee scan). Revocation is a stored flag checked on every call and re-checked inside the
 * write transaction, so it is effective immediately.
 *
 * Scopes are stored as an explicit list (never a wildcard): tools added later do not widen existing tokens.
 */
import crypto from 'node:crypto';
import { getSingleTraineeFromServer, updateTraineeAtomic } from '@/lib/serverStore';
import { isSupabaseConfigured, loadTraineeAgentAuthFromSupabase } from '@/lib/supabase';
import { AGENT_GUIDE_UPDATED_AT, AGENT_GUIDE_VERSION, guideVersionFrom } from '@/lib/agentGuide';
import type { AgentPreset, AgentScope, AgentTokenEntry, TraineeProfile } from '@/types/nutrition';

export const AGENT_TOKEN_PREFIX = 'spot_pat_';
export const MAX_ACTIVE_AGENT_TOKENS = 5;
export const MAX_AGENT_TOKEN_NAME = 40;
const REVOKED_RETENTION_MS = 30 * 24 * 3600 * 1000;
const TOKEN_RE = /^spot_pat_([A-Za-z0-9_-]{1,300})\.([A-Za-z0-9_-]{43})$/;

export const AGENT_PRESETS: Record<AgentPreset, { scopes: AgentScope[] }> = {
  water_only: { scopes: ['water:write'] },
  // Read-only: own diary + public food catalog. Cannot change anything.
  diary_read: { scopes: ['diary:read', 'foods:read'] },
  // Read + write own diary (meals, metrics, workout, water). Explicit list, never a wildcard.
  food_diary: { scopes: ['water:write', 'diary:read', 'diary:write', 'foods:read'] },
  // Everything a trainee agent may do (explicit list). Never password/credentials, token management or account deletion.
  full_access: {
    scopes: [
      'water:write', 'diary:read', 'diary:write', 'foods:read', 'prefs:read', 'prefs:write',
      'ai:use', 'media:read', 'media:write', 'chat:read', 'chat:write',
    ],
  },
};

export function agentTokensEnabled(): boolean {
  return process.env.MCP_AGENT_TOKENS_ENABLED === 'true';
}

export function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

function toB64url(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64url');
}
function fromB64url(s: string): string | null {
  try {
    const out = Buffer.from(s, 'base64url').toString('utf8');
    return out && toB64url(out) === s ? out : null;
  } catch {
    return null;
  }
}

export function parseAgentToken(token: string): { traineeId: string; secret: string } | null {
  const m = TOKEN_RE.exec(token);
  if (!m) return null;
  const traineeId = fromB64url(m[1]);
  return traineeId ? { traineeId, secret: m[2] } : null;
}

export function sanitizeAgentName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩<>]/g, '')
    .trim()
    .slice(0, MAX_AGENT_TOKEN_NAME);
}

export function sessionVersionOf(t: { sessionVersion?: number }): number {
  return Math.max(1, Number(t.sessionVersion) || 1);
}

function entryIsLive(e: AgentTokenEntry, now: number): boolean {
  if (e.revokedAt) return false;
  if (e.expiresAt && Date.parse(e.expiresAt) <= now) return false;
  return true;
}

/** Constant-time lookup over ALL entries (no early exit), so timing does not reveal which one matched. */
export function findLiveAgentToken(
  t: Pick<TraineeProfile, 'agentTokens' | 'agentAccessDisabled' | 'status' | 'sessionVersion'>,
  secret: string,
  now = Date.now()
): AgentTokenEntry | null {
  const given = Buffer.from(hashSecret(secret), 'hex');
  let found: AgentTokenEntry | null = null;
  for (const e of t.agentTokens || []) {
    const stored = Buffer.from(typeof e.hash === 'string' ? e.hash : '', 'hex');
    const match = stored.length === given.length && crypto.timingSafeEqual(stored, given);
    if (match && entryIsLive(e, now)) found = e;
  }
  if (!found) return null;
  if (t.agentAccessDisabled === true) return null;
  // Fail-safe revocation: every code path that bumps sessionVersion (coach password reset, force logout, pause, ...) kills the agents too.
  if (sessionVersionOf(t) !== found.sv) return null;
  if ((t.status || 'active') !== 'active') return null;
  return found;
}

export type AgentAuthResult = { traineeId: string; entry: AgentTokenEntry };

/** Resolve a raw bearer token to its live entry, or null (unknown, malformed, revoked, expired, disabled, inactive). */
export async function authenticateAgentToken(token: string, now = Date.now()): Promise<AgentAuthResult | null> {
  const parsed = parseAgentToken(token);
  if (!parsed) return null;
  let trainee: Pick<TraineeProfile, 'id' | 'status' | 'sessionVersion' | 'agentTokens' | 'agentAccessDisabled'> | null | undefined;
  if (isSupabaseConfigured) {
    // Light read (no logs blob). A DB outage fails closed (null); only an unsupported select falls back to the full read.
    const light = await loadTraineeAgentAuthFromSupabase(parsed.traineeId);
    if (light.kind === 'ok') trainee = light.trainee;
    else if (light.kind === 'unavailable') return null;
  }
  if (trainee === undefined) trainee = await getSingleTraineeFromServer(parsed.traineeId);
  if (!trainee) {
    findLiveAgentToken({ agentTokens: [], status: 'active', sessionVersion: 1 }, parsed.secret, now); // keep the work comparable
    return null;
  }
  const entry = findLiveAgentToken(trainee, parsed.secret, now);
  return entry ? { traineeId: trainee.id, entry } : null;
}

/** Drops tombstones older than 30 days and keeps at most MAX_TOMBSTONES of the rest, so create/revoke loops cannot bloat the trainee row. */
const MAX_TOMBSTONES = 5;
function prune(list: AgentTokenEntry[], now: number): AgentTokenEntry[] {
  const recent = list.filter((e) => !e.revokedAt || now - Date.parse(e.revokedAt) < REVOKED_RETENTION_MS);
  const dead = recent.filter((e) => e.revokedAt).sort((a, b) => Date.parse(b.revokedAt!) - Date.parse(a.revokedAt!));
  const drop = new Set(dead.slice(MAX_TOMBSTONES).map((e) => e.id));
  return recent.filter((e) => !drop.has(e.id));
}

export type CreateAgentTokenResult =
  | { ok: true; token: string; entry: AgentTokenEntry }
  | { ok: false; code: 'INVALID_INPUT' | 'LIMIT' | 'NOT_FOUND' | 'INACTIVE' };

export async function createAgentToken(
  traineeId: string,
  input: { name: string; preset: AgentPreset; expiresInDays?: number; guideVersion?: unknown },
  now = new Date()
): Promise<CreateAgentTokenResult> {
  const name = sanitizeAgentName(input.name);
  const preset = Object.hasOwn(AGENT_PRESETS, input.preset) ? AGENT_PRESETS[input.preset] : undefined;
  if (!name || !preset) return { ok: false, code: 'INVALID_INPUT' };
  const days = input.expiresInDays;
  if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 365)) {
    return { ok: false, code: 'INVALID_INPUT' };
  }

  const secret = crypto.randomBytes(32).toString('base64url');
  const entry: AgentTokenEntry = {
    id: crypto.randomBytes(8).toString('hex'),
    name,
    hash: hashSecret(secret),
    scopes: [...preset.scopes],
    preset: input.preset,
    sv: 1, // replaced with the trainee's real sessionVersion inside the transaction
    createdAt: now.toISOString(),
    guideVersion: guideVersionFrom(input.guideVersion),
    ...(days ? { expiresAt: new Date(now.getTime() + days * 86400000).toISOString() } : {}),
  };

  let outcome: CreateAgentTokenResult | null = null;
  const { prev } = await updateTraineeAtomic(traineeId, (t) => {
    outcome = null;
    if ((t.status || 'active') !== 'active') {
      outcome = { ok: false, code: 'INACTIVE' };
      return t;
    }
    // Tokens killed by a sessionVersion bump are dead for good: tombstone them so they neither count nor linger.
    const sv = sessionVersionOf(t);
    const swept = (t.agentTokens || []).map((e) =>
      !e.revokedAt && e.sv !== sv ? { ...e, hash: '', revokedAt: now.toISOString() } : e
    );
    const list = prune(swept, now.getTime());
    if (list.filter((e) => entryIsLive(e, now.getTime())).length >= MAX_ACTIVE_AGENT_TOKENS) {
      outcome = { ok: false, code: 'LIMIT' };
      return t;
    }
    const pinned: AgentTokenEntry = { ...entry, sv: sessionVersionOf(t) };
    outcome = { ok: true, token: `${AGENT_TOKEN_PREFIX}${toB64url(traineeId)}.${secret}`, entry: pinned };
    return { ...t, agentTokens: [...list, pinned] };
  });
  if (!prev) return { ok: false, code: 'NOT_FOUND' };
  return outcome ?? { ok: false, code: 'NOT_FOUND' };
}

/** Revoke one token (tombstone keeps id/name for the audit trail; the hash is wiped). Returns false if not found. */
export async function revokeAgentToken(traineeId: string, tokenId: string, now = new Date()): Promise<boolean> {
  let hit = false;
  await updateTraineeAtomic(traineeId, (t) => {
    hit = false;
    const list = (t.agentTokens || []).map((e) => {
      if (e.id !== tokenId || e.revokedAt) return e;
      hit = true;
      return { ...e, hash: '', revokedAt: now.toISOString() };
    });
    return hit ? { ...t, agentTokens: list } : t;
  });
  return hit;
}

/** "Disconnect all agents": used by the UI button and by password change (when the user keeps the checkbox on). */
export async function revokeAllAgentTokens(traineeId: string, now = new Date()): Promise<number> {
  let count = 0;
  await updateTraineeAtomic(traineeId, (t) => {
    count = 0;
    const list = (t.agentTokens || []).map((e) => {
      if (e.revokedAt) return e;
      count++;
      return { ...e, hash: '', revokedAt: now.toISOString() };
    });
    return count ? { ...t, agentTokens: list } : t;
  });
  return count;
}

export async function setAgentAccessDisabled(traineeId: string, disabled: boolean): Promise<boolean> {
  const { prev } = await updateTraineeAtomic(traineeId, (t) =>
    (t.agentAccessDisabled === true) === disabled ? t : { ...t, agentAccessDisabled: disabled }
  );
  return Boolean(prev);
}

type GuideHolder = Pick<TraineeProfile, 'agentTokens' | 'agentAccessDisabled' | 'sessionVersion'>;

/**
 * Set when a working agent that may write to the diary was connected before the latest news. It stays in the bell, as
 * read, after the user copied or dismissed it: they may have forgotten to paste.
 */
export function agentGuideNoticeFor(t: GuideHolder, now = Date.now()): TraineeProfile['agentGuideNotice'] {
  if (!agentTokensEnabled() || t.agentAccessDisabled === true) return undefined;
  const sv = sessionVersionOf(t);
  const behind = (e: AgentTokenEntry) => (e.guideVersion ?? 1) < AGENT_GUIDE_VERSION;
  const older = (t.agentTokens || []).filter(
    (e) =>
      entryIsLive(e, now) && e.sv === sv && e.scopes.includes('diary:write') && (behind(e) || e.createdAt < AGENT_GUIDE_UPDATED_AT)
  );
  if (older.length === 0) return undefined;
  return { version: AGENT_GUIDE_VERSION, at: AGENT_GUIDE_UPDATED_AT, ...(older.some(behind) ? {} : { read: true }) };
}

/** The user copied (or dismissed) prompt `version`: same array back when nothing changes. */
export function markAgentGuideSeen(tokens: TraineeProfile['agentTokens'], version: unknown): TraineeProfile['agentTokens'] {
  const v = guideVersionFrom(version);
  return tokens?.some((e) => (e.guideVersion ?? 1) < v)
    ? tokens.map((e) => ((e.guideVersion ?? 1) < v ? { ...e, guideVersion: v } : e))
    : tokens;
}

/** What the UI may see: never the hash. */
export function publicAgentTokens(t: Pick<TraineeProfile, 'agentTokens' | 'sessionVersion'>, now = Date.now()) {
  const sv = sessionVersionOf(t);
  // A token whose pinned sessionVersion is stale (credential reset, force logout, ...) no longer works: do not show it as connected.
  return (t.agentTokens || []).filter((e) => e.revokedAt || e.sv === sv).map((e) => ({
    id: e.id,
    name: e.name,
    scopes: e.scopes,
    preset: e.preset,
    createdAt: e.createdAt,
    expiresAt: e.expiresAt,
    lastUsedAt: e.lastUsedAt,
    revokedAt: e.revokedAt,
    active: entryIsLive(e, now),
  }));
}

export { buildAgentConnectionPrompt } from '@/lib/agentPrompt';
