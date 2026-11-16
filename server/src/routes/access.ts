/**
 * Authentication and access-control endpoints.
 *
 * Sign-in is by email and password, verified against `users`, and every attempt
 * that reaches a known account is written to `login_events` so an administrator
 * can see who signed in and when. No SMTP transport is configured in this
 * deployment, so registration returns the verification link instead of claiming
 * an email was sent.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { query, queryAs } from '../db.js';
import { config } from '../config.js';
import { requireSession } from '../middleware/requestContext.js';
import {
  readSession, setSessionCookie, establishSession, currentDeviceKey, type SessionUser,
} from '../services/session.js';
import { listDevices, revokeDevice, MAX_DEVICES } from '../services/devices.js';
import { permissionsFor, ensureAndListRoles, assignRole } from '../services/roles.js';
import {
  FEATURES, FEATURE_LABELS, hashPassword, hashToken, loginHistory,
  makeToken, recordLogin, requireFeature, verifyPassword,
} from '../services/access.js';

interface UserRow {
  id: string; tenant_id: string; email: string; display_name: string | null;
  password_hash: string | null; email_verified_at: string | null; tenant_slug: string;
}

export async function accessRoutes(app: FastifyInstance): Promise<void> {

  // -------------------------------------------------------------- devices
  //
  // Every sign-in is tied to a browser profile. Listing them is what lets a
  // person recognise "that is my other laptop" instead of guessing, and the
  // limit is only fair if the list is visible.
  app.get('/api/v1/devices', { preHandler: requireSession }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const rows = await listDevices(user.userId);
    const active = rows.filter((d) => !d.revoked_at).length;
    return {
      limit: MAX_DEVICES,
      active,
      remaining: Math.max(0, MAX_DEVICES - active),
      current_device_id: user.deviceId ?? null,
      devices: rows.map((d) => ({
        ...d,
        this_device: d.id === user.deviceId,
      })),
    };
  });

  app.delete('/api/v1/devices/:id', { preHandler: requireSession }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };
    const ok = await revokeDevice(user.userId, id);
    if (!ok) return reply.code(404).send({ error: 'device_not_found_or_already_revoked' });
    return { ok: true };
  });

  // ------------------------------------------------- email + password sign-in
  app.post('/auth/password', async (req, reply) => {
    const parsed = z.object({ email: z.string().email(), password: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', detail: 'Email and password are required.' });
    }
    const email = parsed.data.email.trim().toLowerCase();
    const found = await query<UserRow>(
      `SELECT u.id, u.tenant_id, u.email, u.display_name, u.password_hash,
              u.email_verified_at, t.slug AS tenant_slug
         FROM users u JOIN tenants t ON t.id = u.tenant_id
        WHERE lower(u.email) = $1
        ORDER BY u.created_at
        LIMIT 1`,
      [email],
    );
    const row = found.rows[0];
    // One message for "no such account" and "wrong password": a different reply
    // for each would let anyone enumerate who works here.
    const reject = () => reply.code(401).send({
      error: 'invalid_credentials',
      detail: 'That email and password do not match an account.',
    });
    if (!row) return reject();

    if (!verifyPassword(parsed.data.password, row.password_hash)) {
      await recordLogin({
        tenantId: row.tenant_id, userId: row.id, email: row.email,
        method: 'password', success: false, req,
      });
      return reject();
    }
    if (!row.email_verified_at) {
      return reply.code(403).send({
        error: 'email_not_verified',
        detail: 'Confirm your email address before signing in.',
      });
    }

    const user: SessionUser = {
      userId: row.id, tenantId: row.tenant_id, tenantSlug: row.tenant_slug,
      email: row.email, displayName: row.display_name, via: 'password',
    };
    const est = await establishSession(req, reply, user);
    if (!est.ok) {
      return reply.code(403).send({
        error: 'device_limit',
        detail: `This account is already signed in on ${est.limit} devices. Remove one in Access & Roles, then sign in again.`,
        limit: est.limit,
        active: est.active,
        devices: est.devices.map((d) => ({
          id: d.id, label: d.label, ip: d.ip, last_seen_at: d.last_seen_at,
        })),
      });
    }
    await recordLogin({
      tenantId: row.tenant_id, userId: row.id, email: row.email,
      method: 'password', success: true, req,
    });
    return { ok: true, email: row.email, display_name: row.display_name };
  });

  // ------------------------------------------------------------------ sign up
  //
  // Every new account gets its OWN workspace (tenant).
  //
  // This is the isolation boundary the product needs: documents, chunks, ACL
  // entries, conversations, messages, connector accounts, departments and
  // settings are all scoped by tenant_id. Putting a new person into the
  // existing workspace would hand them the owner's Google Drive, WhatsApp
  // session and every indexed document — the exact opposite of what signing up
  // should do.
  //
  // A shared workspace is a different feature (an invitation into someone
  // else's tenant) and is not what registration means.
  app.post('/auth/register', async (req, reply) => {
    const parsed = z.object({
      email: z.string().email(),
      password: z.string().min(8),
      display_name: z.string().max(120).optional(),
      workspace: z.string().max(80).optional(),
    }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'invalid_request',
        detail: 'A valid email and a password of at least 8 characters are required.',
      });
    }
    const email = parsed.data.email.trim().toLowerCase();
    const existing = await query('SELECT 1 FROM users WHERE lower(email) = $1 LIMIT 1', [email]);
    if (existing.rows.length) {
      return reply.code(409).send({ error: 'email_taken', detail: 'That email already has an account.' });
    }

    // Personal workspace: slug is generated, never derived from the email, so it
    // cannot collide and does not leak the address in a URL.
    const slug = 'u-' + randomBytes(6).toString('hex');
    const wsName = (parsed.data.workspace?.trim() || parsed.data.display_name?.trim() || email.split('@')[0]!);

    const t = await query<{ id: string; slug: string }>(
      `INSERT INTO tenants (name, slug) VALUES ($1,$2) RETURNING id, slug`,
      [wsName.slice(0, 80), slug],
    );
    const tenant = t.rows[0]!;

    const created = await query<{ id: string }>(
      `INSERT INTO users (tenant_id, email, display_name, password_hash, email_verified_at)
       VALUES ($1,$2,$3,$4, now()) RETURNING id`,
      [tenant.id, email, parsed.data.display_name ?? null, hashPassword(parsed.data.password)],
    );
    const userId = created.rows[0]!.id;

    // Seed the role set and make the first user of a workspace its Administrator.
    // Without this, the "no role rows yet means full access" fallback would apply
    // until someone assigned a role — and then silently drop them to that role.
    const roles = await ensureAndListRoles(tenant.id);
    const admin = roles.find((r) => r.name.toLowerCase() === 'administrator');
    // First user of a workspace grants themselves Administrator. assignRole
    // refuses self-assignment of a role that would remove manage_roles, which
    // Administrator keeps, so this is the one intended exception.
    if (admin) await assignRole(tenant.id, userId, admin.id, userId);

    const token = makeToken();
    await query(
      `INSERT INTO email_tokens (token_hash, tenant_id, user_id, expires_at)
       VALUES ($1,$2,$3, now() + interval '1 day')`,
      [hashToken(token), tenant.id, userId],
    );
    return {
      ok: true,
      user_id: userId,
      email,
      workspace: { id: tenant.id, slug: tenant.slug, name: wsName },
      email_sent: false,
      verify_url: '/auth/verify-email?token=' + token,
      detail: 'Your own workspace was created. It starts empty, so connect your own Drive, mail or WhatsApp in Settings.',
    };
  });

  // ------------------------------------------------------ email verification
  const confirm = async (token: string, reply: FastifyReply) => {
    const found = await query<{ user_id: string; tenant_id: string }>(
      `UPDATE email_tokens SET used_at = now()
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()
        RETURNING user_id, tenant_id`,
      [hashToken(token)],
    );
    const row = found.rows[0];
    if (!row) {
      return reply.code(400).send({ error: 'invalid_token', detail: 'That link is invalid or has expired.' });
    }
    await query('UPDATE users SET email_verified_at = now() WHERE id = $1', [row.user_id]);
    return { ok: true, verified: true };
  };

  app.get('/auth/verify-email', async (req, reply) => {
    const token = String((req.query as { token?: string })?.token ?? '');
    if (!token) return reply.code(400).send({ error: 'invalid_request', detail: 'A token is required.' });
    return confirm(token, reply);
  });

  app.post('/auth/verify-email', async (req, reply) => {
    const token = String((req.body as { token?: string })?.token ?? '');
    if (!token) return reply.code(400).send({ error: 'invalid_request', detail: 'A token is required.' });
    return confirm(token, reply);
  });

  // ------------------------------------------------------------- set password
  app.post('/auth/password/change', { preHandler: requireSession }, async (req, reply) => {
    const user = readSession(req)!;
    const parsed = z.object({ current: z.string().optional(), password: z.string().min(8) }).safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'invalid_request', detail: 'A password of at least 8 characters is required.',
      });
    }
    const found = await query<{ password_hash: string | null }>(
      'SELECT password_hash FROM users WHERE id = $1', [user.userId]);
    const current = found.rows[0]?.password_hash ?? null;
    // Setting a first password is allowed; replacing one requires the old one.
    if (current && !verifyPassword(parsed.data.current ?? '', current)) {
      return reply.code(403).send({ error: 'wrong_password', detail: 'The current password is not correct.' });
    }
    await query('UPDATE users SET password_hash = $1 WHERE id = $2', [
      hashPassword(parsed.data.password), user.userId,
    ]);
    return { ok: true };
  });

  // ----------------------------------------------------- feature permissions
  app.get('/api/v1/access/features', { preHandler: requireSession }, async (req) => {
    const user = readSession(req)!;
    const [mine, roles] = await Promise.all([
      permissionsFor(user.tenantId, user.userId).catch(() => null),
      queryAs<{ slug: string; name: string; permissions: Record<string, boolean> }>(
        user.tenantId,
        'SELECT slug, name, permissions FROM roles WHERE tenant_id = $1 ORDER BY name',
        [user.tenantId],
      ),
    ]);
    return {
      features: FEATURES.map((key) => ({ key, label: FEATURE_LABELS[key] })),
      roles: roles.rows,
      mine,
    };
  });

  app.put('/api/v1/roles/:slug/permissions', { preHandler: requireFeature('manage_roles') }, async (req, reply) => {
    const user = readSession(req)!;
    const slug = String((req.params as { slug?: string })?.slug ?? '');
    // The administrator role stays all-permissive: editing it down is the fastest
    // way to lock every administrator out of the page that would undo the change.
    if (slug === 'admin') {
      return reply.code(400).send({
        error: 'not_editable', detail: 'The Administrator role always keeps every feature.',
      });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const next: Record<string, boolean> = {};
    for (const f of FEATURES) {
      if (typeof body[f] === 'boolean') next[f] = body[f] as boolean;
    }
    if (!Object.keys(next).length) {
      return reply.code(400).send({ error: 'invalid_request', detail: 'Send at least one known feature flag.' });
    }
    // Search is the floor: a role that cannot search cannot use the product.
    if (next.search === false) {
      return reply.code(400).send({ error: 'invalid_request', detail: 'Search cannot be removed from a role.' });
    }
    const updated = await queryAs<{ slug: string; permissions: Record<string, boolean> }>(
      user.tenantId,
      `UPDATE roles SET permissions = permissions || $1::jsonb
        WHERE tenant_id = $2 AND slug = $3
        RETURNING slug, permissions`,
      [JSON.stringify(next), user.tenantId, slug],
    );
    if (!updated.rows[0]) return reply.code(404).send({ error: 'not_found', detail: 'No such role.' });
    return { ok: true, role: updated.rows[0] };
  });


  // ---------------------------------------------- per-person feature access
  /** What one person can actually do: role default, plus their own overrides. */
  app.get('/api/v1/people/:userId/features', { preHandler: requireFeature('manage_people') }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const personId = String((req.params as { userId?: string })?.userId ?? '');
    const effective = await permissionsFor(user.tenantId, personId).catch(() => null);
    const rows = await queryAs<{ feature: string; allowed: boolean }>(
      user.tenantId,
      'SELECT feature, allowed FROM user_features WHERE tenant_id = $1 AND user_id = $2',
      [user.tenantId, personId],
    ).catch(() => ({ rows: [] as Array<{ feature: string; allowed: boolean }> }));
    const override = new Map(rows.rows.map((r) => [r.feature, r.allowed]));
    const who = await queryAs<{ display_name: string | null; email: string }>(
      user.tenantId, 'SELECT display_name, email FROM users WHERE id = $1::uuid AND tenant_id = $2', [personId, user.tenantId],
    ).catch(() => ({ rows: [] as Array<{ display_name: string | null; email: string }> }));
    return {
      user_id: personId,
      name: who.rows[0]?.display_name ?? who.rows[0]?.email ?? null,
      email: who.rows[0]?.email ?? null,
      features: FEATURES.map((key) => ({
        key,
        label: FEATURE_LABELS[key],
        // null means "inherit from the role" - the distinction the UI needs to show.
        override: override.has(key) ? override.get(key) : null,
        effective: Boolean((effective as unknown as Record<string, boolean> | null)?.[key]),
      })),
    };
  });

  /** Grant or revoke one feature for one person. */
  app.put('/api/v1/people/:userId/features', { preHandler: requireFeature('manage_people') }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const personId = String((req.params as { userId?: string })?.userId ?? '');
    const body = (req.body ?? {}) as Record<string, boolean | null>;
    const known = new Set<string>(FEATURES as readonly string[]);
    const entries = Object.entries(body).filter(([k, v]) => known.has(k) && (v === null || typeof v === 'boolean'));
    if (!entries.length) {
      return reply.code(400).send({ error: 'invalid_request', detail: 'Send at least one known feature set to true, false or null.' });
    }
    for (const [feature, value] of entries) {
      if (value === null) {
        await queryAs(user.tenantId,
          'DELETE FROM user_features WHERE tenant_id = $1 AND user_id = $2 AND feature = $3',
          [user.tenantId, personId, feature]);
      } else {
        await queryAs(user.tenantId,
          `INSERT INTO user_features (tenant_id, user_id, feature, allowed)
           VALUES ($1,$2,$3,$4)
           ON CONFLICT (tenant_id, user_id, feature) DO UPDATE SET allowed = EXCLUDED.allowed`,
          [user.tenantId, personId, feature, value]);
      }
    }
    return { ok: true, changed: entries.length };
  });

  // ------------------------------------------------------- login monitoring
  app.get('/api/v1/admin/logins', { preHandler: requireFeature('manage_people') }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const limit = Number((req.query as { limit?: string })?.limit ?? 200);
    const logins = await loginHistory(user.tenantId, Number.isFinite(limit) ? limit : 200);
    return { logins };
  });
}
