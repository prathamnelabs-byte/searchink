/**
 * Feature-level access control, email/password sign-in and login auditing.
 *
 * `roles.permissions` already carried a feature matrix, but only `manage_roles`
 * was ever checked, so an Editor could reach anything an Administrator could.
 * These guards put the matrix in force on the endpoints each flag names.
 */
import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { query, queryAs } from '../db.js';
import { permissionsFor, type Permissions } from './roles.js';
import { readSession } from './session.js';

export const FEATURES = [
  'search', 'generate', 'schedule', 'analytics',
  'manage_people', 'manage_roles', 'change_tracking', 'connect_sources', 'conversations',
] as const;
export type Feature = (typeof FEATURES)[number];

export const FEATURE_LABELS: Record<Feature, string> = {
  search: 'Search the workspace',
  generate: 'Ask the assistant and generate documents',
  schedule: 'Schedule and share documents',
  analytics: 'Analytics, briefs and the attention centre',
  manage_people: 'Manage people and read login activity',
  manage_roles: 'Manage roles and permissions',
  change_tracking: 'Track document changes',
  connect_sources: 'Connect and manage data sources',
  conversations: 'Open conversations and message history',
};

/** Guard a route with one feature flag from the caller's role. */
export function requireFeature(feature: Feature) {
  return async function (req: FastifyRequest, reply: FastifyReply): Promise<void> {
    // req.user is populated by attachRequestContext from either a session cookie
    // or an API key; readSession alone would shut out key-based callers.
    const user = req.user ?? readSession(req);
    if (!user) {
      reply.code(401).send({ error: 'unauthenticated', detail: 'Sign in first.' });
      return;
    }
    let perms: Permissions;
    try {
      perms = await permissionsFor(user.tenantId, user.userId);
    } catch {
      reply.code(403).send({ error: 'no_role', detail: 'Your account has no role assigned.' });
      return;
    }
    if (!(perms as unknown as Record<string, boolean>)[feature]) {
      reply.code(403).send({
        error: 'feature_not_allowed',
        feature,
        detail: `Your role does not include "${FEATURE_LABELS[feature]}".`,
      });
    }
  };
}

// ------------------------------------------------------------------ passwords
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return 'scrypt$' + salt.toString('base64url') + '$' + hash.toString('base64url');
}

export function verifyPassword(password: string, stored: string | null): boolean {
  if (!stored) return false;
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const salt = Buffer.from(parts[1] as string, 'base64url');
  const expected = Buffer.from(parts[2] as string, 'base64url');
  const actual = crypto.scryptSync(password, salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export function makeToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// ---------------------------------------------------------------------- audit
export async function recordLogin(args: {
  tenantId: string; userId: string; email: string;
  method: string; success: boolean; req?: FastifyRequest;
}): Promise<void> {
  const ip = args.req ? String(args.req.ip ?? '') : '';
  const agent = args.req ? String(args.req.headers['user-agent'] ?? '') : '';
  try {
    await query(
      `INSERT INTO login_events (tenant_id, user_id, email, method, success, ip, user_agent)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [args.tenantId, args.userId, args.email, args.method, args.success, ip, agent],
    );
    if (args.success) {
      await query('UPDATE users SET last_login_at = now() WHERE id = $1', [args.userId]);
    }
  } catch (err) {
    // Auditing must never block a sign-in that already succeeded.
    console.warn('[access] could not record login:', (err as Error).message);
  }
}

export interface LoginRow {
  id: string; email: string; display_name: string | null;
  method: string; success: boolean; at: string;
  ip: string | null; last_login_at: string | null;
}

export async function loginHistory(tenantId: string, limit = 200): Promise<LoginRow[]> {
  const { rows } = await queryAs<LoginRow>(
    tenantId,
    `SELECT e.id::text AS id, e.email, u.display_name, e.method, e.success,
            e.at, e.ip, u.last_login_at
       FROM login_events e
       LEFT JOIN users u ON u.id = e.user_id
      WHERE e.tenant_id = $1
      ORDER BY e.at DESC
      LIMIT $2`,
    [tenantId, Math.min(Math.max(limit, 1), 1000)],
  );
  return rows;
}
