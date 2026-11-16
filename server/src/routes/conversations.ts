/**
 * Conversation endpoints.
 *
 * Backs the conversation surface: the thread list, one thread with its messages,
 * the people and channel filters, and the state of each messaging connector.
 *
 * Every route is behind `requireSession` and takes the tenant from the session,
 * never from the request, so a thread cannot be opened across workspaces.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireSession } from '../middleware/requestContext.js';
import {
  conversationStats, getThread, listPeople, listThreads,
} from '../services/messaging.js';
import { backfillGmail, gmailStatus, syncGmail } from '../services/gmailSync.js';
import { syncWhatsApp, whatsappStatus } from '../services/whatsapp.js';
import { queryAs } from '../db.js';
import { authorizeUrl, disconnect } from '../services/oauth.js';
import { config } from '../config.js';
import { requireFeature } from '../services/access.js';

export async function conversationRoutes(app: FastifyInstance): Promise<void> {
  // ------------------------------------------------------------ the list
  app.get('/api/v1/conversations', { preHandler: [requireSession, requireFeature('conversations')] }, async (req) => {
    const tenantId = req.user!.tenantId;
    const q = z.object({
      connector: z.string().optional(),
      person: z.string().optional(),
      q: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
      offset: z.coerce.number().int().min(0).optional(),
    }).safeParse(req.query);

    const opts = q.success ? q.data : {};
    const [threads, stats, people] = await Promise.all([
      listThreads(tenantId, opts),
      conversationStats(tenantId),
      listPeople(tenantId, opts.connector),
    ]);
    return {
      threads,
      stats,
      people,
      filters: { connector: opts.connector ?? null, person: opts.person ?? null, q: opts.q ?? null },
    };
  });

  // ------------------------------------------------------- one thread
  app.get('/api/v1/conversations/:id', { preHandler: [requireSession, requireFeature('conversations')] }, async (req, reply) => {
    const tenantId = req.user!.tenantId;
    const { id } = req.params as { id: string };
    const { thread, messages } = await getThread(tenantId, id);
    if (!thread) return reply.code(404).send({ error: 'conversation not found' });
    return { thread, messages };
  });

  // ------------------------------------------------- connector status
  app.get('/api/v1/conversations/connectors', { preHandler: requireSession }, async (req) => {
    const tenantId = req.user!.tenantId;
    const [gmail, whatsapp] = await Promise.all([
      gmailStatus(tenantId),
      whatsappStatus(tenantId),
    ]);
    return { gmail, whatsapp };
  });

  /**
   * Start the Gmail authorisation.
   *
   * Reuses the SAME registered redirect URI as Drive. Google validates the
   * redirect against the ones registered on the OAuth client, so inventing a
   * second path here would fail at consent time. Which connector the callback
   * completes is carried in the state parameter instead.
   */
  app.get('/api/v1/conversations/gmail/connect', { preHandler: requireSession }, async (req) => {
    const tenantId = req.user!.tenantId;
    // "gmail" as the third segment tells the shared callback to store the token
    // under the mail connector rather than Drive.
    const state = `${tenantId}:${req.user!.userId}:gmail`;
    return { url: authorizeUrl(state), scopes: config.GOOGLE_SCOPES };
  });

  app.post('/api/v1/conversations/gmail/disconnect', { preHandler: requireSession }, async (req) => {
    const tenantId = req.user!.tenantId;
    const n = await disconnect(tenantId, 'gmail');
    await queryAs(
      tenantId,
      `UPDATE messages SET document_id = document_id WHERE tenant_id = $1 AND connector = 'gmail'`,
      [tenantId],
    ).catch(() => undefined);
    return { ok: true, accounts_removed: n };
  });

  // --------------------------------------------------- gmail: backfill
  app.post('/api/v1/conversations/gmail/backfill', { preHandler: requireSession }, async (req, reply) => {
    const tenantId = req.user!.tenantId;
    const body = z.object({
      days: z.coerce.number().int().min(1).max(3650).optional(),
      max: z.coerce.number().int().min(1).max(5000).optional(),
    }).safeParse(req.body ?? {});
    const days = body.success ? body.data.days ?? 90 : 90;
    const max = body.success ? body.data.max ?? 800 : 800;

    try {
      const out = await backfillGmail(tenantId, days, max);
      return { ok: true, ...out };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ----------------------------------------------------- gmail: sync
  app.post('/api/v1/conversations/gmail/sync', { preHandler: requireSession }, async (req, reply) => {
    const tenantId = req.user!.tenantId;
    try {
      const out = await syncGmail(tenantId);
      return { ok: true, ...out };
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // -------------------------------------------------- whatsapp: sync
  app.post('/api/v1/conversations/whatsapp/sync', { preHandler: requireSession }, async (req, reply) => {
    const tenantId = req.user!.tenantId;
    const r = await syncWhatsApp(tenantId, req.user!.userId);
    if (!r.ok) {
      return reply.code(409).send({ error: r.reason ?? r.error, reason: r.reason });
    }
    return { ok: true, indexed: r.indexed, fetched: r.fetched, error: r.error,
             remaining: r.remaining ?? 0, skipped: r.skipped ?? 0 };
  });
}
