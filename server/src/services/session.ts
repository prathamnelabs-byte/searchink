/**
 * Identity and session (task 0.9).
 *
 * Real OIDC is used when OIDC_CLIENT_ID / _SECRET / _REDIRECT_URI are all set.
 * When they are not, the plan's own fallback applies:
 *
 *   "Timebox this to 2 days. If it overruns, hardcode one dev user behind a
 *    flag and come back in Phase 2."
 *
 * The fallback is a single development user, resolved from the database, with a
 * signed cookie so the request-context middleware (0.10) has a real session to
 * read. It is refused outright when NODE_ENV=production.
 *
 * The tenant is always taken from the session, never from a request header.
 */
import crypto from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config, isProduction, oidcConfigured } from '../config.js';
import { query } from '../db.js';
import { registerDevice, type DeviceRow } from './devices.js';

const COOKIE = 'ns_session';
const MAX_AGE_S = 60 * 60 * 24 * 30;   // 30 days: an expired cookie showed up to the user as "search returns nothing"

export interface SessionUser {
  userId: string;
  tenantId: string;
  tenantSlug: string;
  email: string;
  displayName: string | null;
  /** 'oidc' once real sign-in is wired; 'dev' while the fallback is in use. */
  via: 'oidc' | 'dev' | 'password' | 'api';
  /** The device this session belongs to, once registered. */
  deviceId?: string;
}

function sign(payload: string): string {
  return crypto.createHmac('sha256', config.SESSION_SECRET).update(payload).digest('base64url');
}

function encode(user: SessionUser): string {
  const body = Buffer.from(JSON.stringify(user)).toString('base64url');
  return `${body}.${sign(body)}`;
}

function decode(token: string | undefined): SessionUser | null {
  if (!token || !token.includes('.')) return null;
  const [body, mac] = token.split('.') as [string, string];
  const expected = sign(body);
  // Constant-time compare: a length-varying compare leaks the signature.
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SessionUser;
  } catch {
    return null;
  }
}

/** Look up the dev user, creating the tenant/user on first use so a fresh
 *  database is immediately usable (pairs with the 0.6 seed script). */
async function devUser(asEmail?: string): Promise<SessionUser | null> {
  if (isProduction) return null; // never allow the fallback in production

  // Dev-only account switch, so the leak test (task 2.7) can exercise two real
  // principals instead of a mocked second identity. The address is still looked
  // up in the database - it selects an existing user, it does not create or
  // impersonate one, and it is unreachable in production by the guard above.
  const email = asEmail ?? config.DEV_USER_EMAIL;
  const rows = await query<{
    user_id: string;
    tenant_id: string;
    tenant_slug: string;
    email: string;
    display_name: string | null;
  }>(
    `SELECT u.id AS user_id, t.id AS tenant_id, t.slug AS tenant_slug,
            u.email, u.display_name
       FROM users u JOIN tenants t ON t.id = u.tenant_id
      WHERE u.email = $1 AND t.slug = $2
      LIMIT 1`,
    [email, config.DEV_TENANT_SLUG],
  );
  const r = rows.rows[0];
  if (!r) return null;
  return {
    userId: r.user_id,
    tenantId: r.tenant_id,
    tenantSlug: r.tenant_slug,
    email: r.email,
    displayName: r.display_name,
    via: 'dev',
  };
}

export function readSession(req: FastifyRequest): SessionUser | null {
  const raw = (req.cookies as Record<string, string | undefined> | undefined)?.[COOKIE];
  return decode(raw);
}

export function setSessionCookie(reply: FastifyReply, user: SessionUser): void {
  reply.setCookie(COOKIE, encode(user), {
    path: '/',
    httpOnly: true,     // the plan specifies httpOnly
    sameSite: 'lax',    // the plan specifies SameSite=Lax
    secure: isProduction,
    maxAge: MAX_AGE_S,
  });
}

const DEVICE_COOKIE = 'ns_device';
const DEVICE_MAX_AGE_S = 60 * 60 * 24 * 365 * 2;

/**
 * The device identity.
 *
 * One browser profile on one machine — nothing more. It is deliberately a random
 * cookie rather than a hardware fingerprint: fingerprints are guessable, shared
 * between identical machines, and a privacy problem, whereas a cookie is exactly
 * as unique as the browser that holds it.
 */
function ensureDeviceKey(req: FastifyRequest, reply: FastifyReply): string {
  const existing = (req.cookies as Record<string, string | undefined> | undefined)?.[DEVICE_COOKIE];
  if (existing && /^[a-f0-9-]{20,64}$/i.test(existing)) return existing;
  const key = crypto.randomUUID();
  reply.setCookie(DEVICE_COOKIE, key, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: isProduction,
    maxAge: DEVICE_MAX_AGE_S,
  });
  return key;
}

export function currentDeviceKey(req: FastifyRequest): string | null {
  const v = (req.cookies as Record<string, string | undefined> | undefined)?.[DEVICE_COOKIE];
  return v && /^[a-f0-9-]{20,64}$/i.test(v) ? v : null;
}

export type SessionResult =
  | { ok: true; deviceId: string | null }
  | { ok: false; reason: 'device_limit'; limit: number; active: number; devices: DeviceRow[] };

/**
 * Sign a person in on this device, or refuse because they are at their limit.
 *
 * The refusal happens here and not later: a session that is set and then denied
 * on every request is worse than a sign-in that says why it cannot proceed.
 */
export async function establishSession(
  req: FastifyRequest,
  reply: FastifyReply,
  user: SessionUser,
): Promise<SessionResult> {
  const deviceKey = ensureDeviceKey(req, reply);
  const reg = await registerDevice({
    tenantId: user.tenantId,
    userId: user.userId,
    deviceKey,
    userAgent: req.headers['user-agent'],
    ip: req.ip,
  });

  if (!reg.ok) {
    return { ok: false, reason: 'device_limit', limit: reg.limit, active: reg.active, devices: reg.devices };
  }

  setSessionCookie(reply, { ...user, deviceId: reg.deviceId ?? undefined });
  return { ok: true, deviceId: reg.deviceId };
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(COOKIE, { path: '/' });
}

export async function sessionRoutes(app: FastifyInstanceLike): Promise<void> {
  app.get('/auth/login', async (req, reply) => {
    if (oidcConfigured) {
      // Real OIDC path. Kept intact so enabling it is configuration, not a rewrite.
      const state = crypto.randomBytes(16).toString('base64url');
      reply.setCookie('ns_oidc_state', state, {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: isProduction,
        maxAge: 600,
      });
      const url = new URL(`${config.OIDC_ISSUER}/o/oauth2/v2/auth`);
      url.searchParams.set('client_id', config.OIDC_CLIENT_ID!);
      url.searchParams.set('redirect_uri', config.OIDC_REDIRECT_URI!);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('scope', 'openid email profile');
      url.searchParams.set('state', state);
      return reply.redirect(url.toString());
    }

    if (isProduction) {
      return reply.code(501).send({
        error: 'oidc_not_configured',
        detail: 'Set OIDC_CLIENT_ID, OIDC_CLIENT_SECRET and OIDC_REDIRECT_URI.',
      });
    }

    const asEmail =
      typeof req.query === 'object' && req.query && 'as' in req.query
        ? String((req.query as { as?: string }).as ?? '') || undefined
        : undefined;
    const user = await devUser(asEmail);
    if (!user) {
      return reply.code(503).send({
        error: 'dev_user_missing',
        detail: `Run \`npm run seed\` to create ${config.DEV_USER_EMAIL} in tenant "${config.DEV_TENANT_SLUG}".`,
      });
    }
    const est = await establishSession(req, reply, user);
    if (!est.ok) {
      return reply.code(403).send({
        error: 'device_limit',
        detail: `This account is already signed in on ${est.limit} devices. Remove one in Access & Roles, then try again.`,
        limit: est.limit,
        active: est.active,
        devices: est.devices,
      });
    }
    // Only a same-origin path may be redirected to: `next` is now written by the
    // page itself, so an absolute URL here would be an open redirect.
    const rawNext = typeof req.query === 'object' && req.query && 'next' in req.query
      ? String((req.query as { next?: string }).next ?? '/')
      : '/';
    const back = /^\/(?!\/)[^\\]*$/.test(rawNext) ? rawNext : '/';
    return reply.redirect(back);
  });

  app.post('/auth/logout', async (_req, reply) => {
    clearSessionCookie(reply);
    return reply.code(204).send();
  });
}

/** Minimal structural type so this module does not depend on the app builder. */
interface FastifyInstanceLike {
  get: (path: string, handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => void;
  post: (path: string, handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) => void;
}

export const SESSION_COOKIE = COOKIE;
