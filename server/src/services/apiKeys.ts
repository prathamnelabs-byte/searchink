/**
 * API key issuing, resolution and use tracking.
 *
 * A key is `sk_live_` followed by 32 random bytes in hex. We store its SHA-256
 * hash and a short prefix for display; the plaintext is returned once and never
 * persisted. Lookup hashes the presented key and matches on the hash, so a
 * database read cannot reveal a usable key.
 *
 * A key carries three things beyond its identity: the scopes it may use, an
 * optional expiry, and a record of what it has done.
 */
import crypto from 'node:crypto';
import { query } from '../db.js';

export const ALL_SCOPES = [
  'ask', 'search', 'context', 'departments', 'documents',
  'changes', 'graph', 'media', 'meetings', 'conversations', 'sources',
  'write',
] as const;

/**
 * What a new key gets when the caller does not choose.
 *
 * Everything read-only, nothing that changes a record. `write` must be asked for
 * deliberately: an agent that can create documents should be a decision, not a
 * default that happens because nobody unticked a box.
 */
export const DEFAULT_SCOPES: string[] = [
  'ask', 'search', 'context', 'departments', 'documents',
  'changes', 'graph', 'media', 'meetings', 'conversations', 'sources',
];
export type Scope = (typeof ALL_SCOPES)[number];

export interface IssuedKey {
  id: string;
  name: string;
  prefix: string;
  key: string;          // plaintext — shown once, never stored
  webhook_secret: string; // used to sign callbacks; shown once
  scopes: string[];
  expires_at: string | null;
  monthly_quota: number | null;
  created_at: string;
}

export interface KeyRow {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  created_at: string;
  expires_at: string | null;
  monthly_quota: number | null;
  last_used_at: string | null;
  revoked_at: string | null;
  calls_7d: number;
}

const PREFIX = 'sk_live_';

function hash(key: string): string {
  return crypto.createHash('sha256').update(key).digest('hex');
}

export function sanitiseScopes(input?: string[] | null): Scope[] {
  if (!input || !input.length) return [...DEFAULT_SCOPES] as Scope[];
  const wanted = new Set(input.filter((s): s is Scope => (ALL_SCOPES as readonly string[]).includes(s)));
  // A key with no valid scope would authenticate and then fail every call; refuse
  // that at issue time instead of leaving a key that cannot be used.
  return wanted.size ? [...wanted] : ['search'];
}

export async function issueKey(
  tenantId: string,
  userId: string,
  name: string,
  opts: { scopes?: string[] | null; expiresInDays?: number | null; monthlyQuota?: number | null } = {},
): Promise<IssuedKey> {
  const raw = PREFIX + crypto.randomBytes(32).toString('hex');
  // Shown once, alongside the key: the receiver needs it to verify deliveries.
  const webhookSecret = 'whsec_' + crypto.randomBytes(24).toString('hex');
  const prefix = raw.slice(0, PREFIX.length + 6) + '…';
  const scopes = sanitiseScopes(opts.scopes);
  const days = opts.expiresInDays && opts.expiresInDays > 0 ? Math.min(opts.expiresInDays, 3650) : null;
  const quota = opts.monthlyQuota && opts.monthlyQuota > 0 ? Math.min(opts.monthlyQuota, 1_000_000) : null;

  const r = await query<{ id: string; created_at: string; expires_at: string | null }>(
    `INSERT INTO api_keys (tenant_id, name, prefix, key_hash, created_by, scopes, expires_at, monthly_quota, webhook_secret)
     VALUES ($1,$2,$3,$4,$5,$6,
             CASE WHEN $7::int IS NULL THEN NULL ELSE now() + ($7::int || ' days')::interval END,
             $8, $9)
     RETURNING id, created_at, expires_at`,
    [tenantId, name.slice(0, 80) || 'Untitled key', prefix, hash(raw), userId, scopes, days, quota, webhookSecret],
  );
  const row = r.rows[0]!;
  return {
    id: row.id, name, prefix, key: raw, webhook_secret: webhookSecret, scopes,
    expires_at: row.expires_at, monthly_quota: quota, created_at: row.created_at,
  };
}

export async function listKeys(tenantId: string): Promise<KeyRow[]> {
  const r = await query<KeyRow>(
    `SELECT k.id, k.name, k.prefix, k.scopes, k.created_at, k.expires_at,
            k.monthly_quota, k.last_used_at, k.revoked_at,
            (SELECT count(*)::int FROM api_calls c
              WHERE c.key_id = k.id AND c.created_at > now() - interval '7 days') AS calls_7d
       FROM api_keys k
      WHERE k.tenant_id = $1
      ORDER BY k.created_at DESC`,
    [tenantId],
  );
  return r.rows;
}

export async function revokeKey(tenantId: string, id: string): Promise<boolean> {
  const r = await query(
    `UPDATE api_keys SET revoked_at = now()
      WHERE tenant_id = $1 AND id = $2 AND revoked_at IS NULL`,
    [tenantId, id],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Change a key in place.
 *
 * Without this, tightening a scope or extending an expiry meant revoking the key
 * and issuing another — which breaks every client already using it, and pushes
 * people towards leaving a key too permissive rather than narrowing it.
 * Only the fields supplied are touched; `undefined` means "leave it".
 */
export async function updateKey(
  tenantId: string,
  id: string,
  patch: { name?: string; scopes?: string[]; expires_in_days?: number | null },
): Promise<KeyRow | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  let n = 1;

  if (patch.name !== undefined) {
    sets.push(`name = $${n++}`);
    values.push(patch.name);
  }
  if (patch.scopes !== undefined) {
    sets.push(`scopes = $${n++}`);
    values.push(patch.scopes);
  }
  if (patch.expires_in_days !== undefined) {
    if (patch.expires_in_days === null) {
      sets.push('expires_at = NULL');
    } else {
      sets.push(`expires_at = now() + ($${n++} || ' days')::interval`);
      values.push(String(patch.expires_in_days));
    }
  }

  if (sets.length === 0) return null;

  const r = await query<KeyRow>(
    `UPDATE api_keys SET ${sets.join(', ')}
      WHERE tenant_id = $${n++} AND id = $${n} AND revoked_at IS NULL
      RETURNING id, name, prefix, scopes, created_at, expires_at,
                monthly_quota, last_used_at, revoked_at, 0::int AS calls_7d`,
    [...values, tenantId, id],
  );
  return r.rows[0] ?? null;
}

export interface ResolvedKey {
  tenantId: string;
  userId: string;
  tenantSlug: string;
  email: string;
  displayName: string | null;
  keyId: string;
  scopes: string[];
  monthlyQuota: number | null;
}

/**
 * Resolve a presented key to a tenant and user.
 *
 * Returns null for a malformed, unknown, revoked or expired key — callers turn
 * that into a 401 and never learn which of those it was.
 */
export async function resolveKey(presented: string): Promise<ResolvedKey | null> {
  if (!presented || !presented.startsWith(PREFIX)) return null;
  const r = await query<{
    id: string; tenant_id: string; created_by: string | null; tenant_slug: string;
    email: string; display_name: string | null; scopes: string[]; monthly_quota: number | null;
  }>(
    `SELECT k.id, k.tenant_id, k.created_by, t.slug AS tenant_slug,
            u.email, u.display_name, k.scopes, k.monthly_quota
       FROM api_keys k
       JOIN tenants t ON t.id = k.tenant_id
       LEFT JOIN users u ON u.id = k.created_by
      WHERE k.key_hash = $1
        AND k.revoked_at IS NULL
        AND (k.expires_at IS NULL OR k.expires_at > now())`,
    [hash(presented)],
  );
  const row = r.rows[0];
  if (!row || !row.created_by || !row.email) return null;

  // last_used_at is diagnostic only; a failure here must not reject the call.
  void query('UPDATE api_keys SET last_used_at = now() WHERE id = $1', [row.id]).catch(() => {});

  return {
    tenantId: row.tenant_id,
    userId: row.created_by,
    tenantSlug: row.tenant_slug,
    email: row.email,
    displayName: row.display_name,
    keyId: row.id,
    scopes: row.scopes ?? [],
    monthlyQuota: row.monthly_quota,
  };
}

/** One row per call, written after the response so it never delays the caller. */
export async function recordCall(
  tenantId: string,
  keyId: string,
  method: string,
  path: string,
  status: number,
  durationMs: number,
  usage?: { in: number; out: number } | null,
  client?: string | null,
): Promise<void> {
  await query(
    `INSERT INTO api_calls (tenant_id, key_id, method, path, status, duration_ms, tokens_in, tokens_out, client)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [tenantId, keyId, method, path.slice(0, 300), status, Math.round(durationMs),
      Math.round(usage?.in ?? 0), Math.round(usage?.out ?? 0), (client ?? 'unknown').slice(0, 60)],
  );
}

export interface AgentRollup {
  key_id: string | null;
  key_name: string;
  client: string;
  calls: number;
  errors: number;
  tokens_in: number;
  tokens_out: number;
  last_call_at: string | null;
}

export interface RecentCall {
  at: string;
  client: string;
  key_name: string;
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  tokens_in: number;
  tokens_out: number;
}

/**
 * Who has been calling, from which key, and what it cost.
 *
 * Grouped by key *and* client because one key can be shared by two agents, and a
 * single agent can rotate keys — the useful question is "what did Claude do this
 * week", not "how many calls did key 4 make".
 */
export async function activityForTenant(
  tenantId: string,
  days = 7,
): Promise<{ rollups: AgentRollup[]; recent: RecentCall[]; totals: { calls: number; errors: number; tokens: number } }> {
  const window = Math.min(Math.max(days, 1), 90);

  const roll = await query<AgentRollup>(
    `SELECT c.key_id,
            coalesce(k.name, '(revoked key)') AS key_name,
            c.client,
            count(*)::int AS calls,
            count(*) FILTER (WHERE c.status >= 400)::int AS errors,
            coalesce(sum(c.tokens_in),0)::int AS tokens_in,
            coalesce(sum(c.tokens_out),0)::int AS tokens_out,
            max(c.created_at)::text AS last_call_at
       FROM api_calls c
       LEFT JOIN api_keys k ON k.id = c.key_id
      WHERE c.tenant_id = $1 AND c.created_at > now() - ($2::int || ' days')::interval
      GROUP BY c.key_id, k.name, c.client
      ORDER BY count(*) DESC
      LIMIT 50`,
    [tenantId, window],
  );

  const recent = await query<RecentCall>(
    `SELECT c.created_at::text AS at,
            c.client,
            coalesce(k.name, '(revoked key)') AS key_name,
            c.method, c.path, c.status, c.duration_ms, c.tokens_in, c.tokens_out
       FROM api_calls c
       LEFT JOIN api_keys k ON k.id = c.key_id
      WHERE c.tenant_id = $1 AND c.created_at > now() - ($2::int || ' days')::interval
      ORDER BY c.created_at DESC
      LIMIT 60`,
    [tenantId, window],
  );

  const totals = roll.rows.reduce(
    (acc, r) => ({
      calls: acc.calls + r.calls,
      errors: acc.errors + r.errors,
      tokens: acc.tokens + r.tokens_in + r.tokens_out,
    }),
    { calls: 0, errors: 0, tokens: 0 },
  );

  return { rollups: roll.rows, recent: recent.rows, totals };
}

export interface UsageRow {
  path: string;
  status: number;
  calls: number;
}

export async function usageForKey(
  tenantId: string,
  keyId: string,
  days = 7,
): Promise<{
  total: number; errors: number; by_path: UsageRow[];
  last_call_at: string | null; tokens_in: number; tokens_out: number;
}> {
  const window = Math.min(Math.max(days, 1), 90);
  const totals = await query<{ total: string; errors: string; last: string | null; tin: string; tout: string }>(
    `SELECT count(*)::text AS total,
            count(*) FILTER (WHERE status >= 400)::text AS errors,
            max(created_at)::text AS last,
            coalesce(sum(tokens_in),0)::text AS tin,
            coalesce(sum(tokens_out),0)::text AS tout
       FROM api_calls
      WHERE tenant_id = $1 AND key_id = $2
        AND created_at > now() - ($3::int || ' days')::interval`,
    [tenantId, keyId, window],
  );
  const rows = await query<UsageRow>(
    `SELECT path, status, count(*)::int AS calls
       FROM api_calls
      WHERE tenant_id = $1 AND key_id = $2
        AND created_at > now() - ($3::int || ' days')::interval
      GROUP BY path, status
      ORDER BY count(*) DESC
      LIMIT 20`,
    [tenantId, keyId, window],
  );
  return {
    total: Number(totals.rows[0]?.total ?? 0),
    errors: Number(totals.rows[0]?.errors ?? 0),
    by_path: rows.rows,
    last_call_at: totals.rows[0]?.last ?? null,
    tokens_in: Number(totals.rows[0]?.tin ?? 0),
    tokens_out: Number(totals.rows[0]?.tout ?? 0),
  };
}

/** The signing secret for a key, read at delivery time. */
export async function webhookSecretFor(keyId: string): Promise<string | null> {
  const r = await query<{ webhook_secret: string | null }>(
    'SELECT webhook_secret FROM api_keys WHERE id = $1',
    [keyId],
  );
  return r.rows[0]?.webhook_secret ?? null;
}
