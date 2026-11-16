/**
 * Task 0.10 - request context.
 *
 * Loads the session user and their tenant onto the request. Routes that need an
 * identity call `requireSession`, which returns 401 (not 500) when there is no
 * valid session.
 *
 * The tenant comes from the signed session cookie. It is never read from a
 * header or query parameter, because a client-supplied tenant is
 * indistinguishable from a forged one.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { principalSetFor, type PrincipalSet } from '../services/principals.js';
import { readSession, type SessionUser } from '../services/session.js';
import { permissionsFor } from '../services/roles.js';
import { resolveKey } from '../services/apiKeys.js';
import { isDeviceActive } from '../services/devices.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: SessionUser;
    /**
     * The caller's principal set (task 2.3), derived from the session on every
     * request. Routes read it; nothing accepts it from the client.
     */
    principals?: PrincipalSet;
    /** Set only when the caller authenticated with an API key. */
    apiKey?: { id: string; tenantId: string; scopes: string[]; monthlyQuota: number | null };
    /** The secret as presented, so an internal hop can re-present it. */
    apiKeySecret?: string;
  }
}

/** Populates req.user when a valid session exists. Never rejects. */
export async function attachRequestContext(req: FastifyRequest): Promise<void> {
  const user = readSession(req);
  if (user) {
    // A session outlives a revoked device unless it is checked. Thirty seconds of
    // cache keeps this from becoming a query on every request.
    if (user.deviceId && !(await isDeviceActive(user.deviceId))) {
      return;
    }
    req.user = user;
    req.principals = await principalSetFor(user);
    return;
  }

  // No browser session — an external agent may still be calling with a key.
  // Same identity shape, so every route and permission check works unchanged.
  const presented = bearerFrom(req);
  if (!presented) return;
  const key = await resolveKey(presented);
  if (!key) return;
  const viaKey: SessionUser = {
    userId: key.userId,
    tenantId: key.tenantId,
    tenantSlug: key.tenantSlug,
    email: key.email,
    displayName: key.displayName,
    via: 'api',
  };
  req.user = viaKey;
  req.apiKey = { id: key.keyId, tenantId: key.tenantId, scopes: key.scopes, monthlyQuota: key.monthlyQuota };
  req.apiKeySecret = presented;
  req.principals = await principalSetFor(viaKey);
}

/** Reads a key from the Authorization header or `x-api-key`.
 *
 *  The MCP endpoint also accepts `?key=` because hosted clients build a
 *  connector from a URL alone and not every connector dialog offers a header
 *  field. It is scoped to that one path so no other endpoint starts accepting a
 *  secret in a query string, where it would end up in access logs and referrers.
 */
function bearerFrom(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (typeof header === 'string' && /^Bearer\s+/i.test(header)) {
    return header.replace(/^Bearer\s+/i, '').trim();
  }
  const x = req.headers['x-api-key'];
  if (typeof x === 'string' && x.trim()) return x.trim();

  const url = req.raw.url ?? '';
  if (url.split('?')[0] === '/api/v1/mcp') {
    const q = url.indexOf('key=');
    if (q !== -1) {
      const value = decodeURIComponent((url.slice(q + 4).split('&')[0] ?? '')).trim();
      if (value) return value;
    }
  }
  return null;
}

/**
 * Pre-handler for protected routes.
 *
 * Done when: /me with no cookie returns 401, not 500.
 */
export async function requireSession(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (!req.user) {
    // A typed 401 with a stable shape, so the frontend can distinguish
    // "not signed in" from a server fault and re-authenticate.
    await reply.code(401).send({
      error: 'unauthenticated',
      detail: 'No valid session. GET /auth/login to establish one.',
    });
  }
}

/**
 * Pre-handler for administrative actions (engine restart, configuration).
 *
 * Uses the same permission model as the rest of the product: `manage_roles`
 * is true for Administrators and false for Editors and Viewers. A workspace
 * with no roles configured yet still returns the full set, so an existing
 * single-user install keeps working.
 *
 * Returns 403 with a stable shape rather than 401, because the caller is
 * authenticated - they simply are not allowed to do this.
 */
export async function requireAdmin(
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  if (!req.user) {
    reply.code(401).send({ error: 'unauthenticated' });
    return;
  }
  const perms = await permissionsFor(req.user.tenantId, req.user.userId);
  if (!perms.manage_roles) {
    reply.code(403).send({
      error: 'forbidden',
      detail: 'This action requires an administrator role.',
    });
    return;
  }
}
