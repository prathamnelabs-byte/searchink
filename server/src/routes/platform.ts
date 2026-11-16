/**
 * Platform endpoints: roles, people, analytics, context window, generation.
 *
 * Every route is behind `requireSession`, and every one reads the caller's
 * tenant from the session rather than from the request, so none of them can be
 * pointed at another workspace.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireSession } from '../middleware/requestContext.js';
import {
  assignRole, ensureAndListRoles, listPeople, permissionsFor, revokeRole,
} from '../services/roles.js';
import { corpusAnalytics, documentAnalytics } from '../services/analytics.js';
import { buildContextWindow } from '../services/contextWindow.js';
import { generateDocument, generatedList, outputDir } from '../services/generation.js';
import { requireFeature } from '../services/access.js';

export async function platformRoutes(app: FastifyInstance): Promise<void> {
  // ------------------------------------------------------------- roles
  app.get('/api/v1/roles', { preHandler: requireSession }, async (req) => {
    const tenantId = req.user!.tenantId;
    const [roles, people, mine] = await Promise.all([
      ensureAndListRoles(tenantId),
      listPeople(tenantId),
      permissionsFor(tenantId, req.user!.userId),
    ]);
    return { roles, people, my_permissions: mine };
  });

  app.post('/api/v1/roles/assign', { preHandler: requireSession }, async (req, reply) => {
    const body = z.object({
      user_id: z.string().min(1),
      role_id: z.string().min(1),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'user_id and role_id are required' });

    const tenantId = req.user!.tenantId;
    const mine = await permissionsFor(tenantId, req.user!.userId);
    if (!mine.manage_roles) return reply.code(403).send({ error: 'your role does not allow managing access' });

    const out = await assignRole(tenantId, body.data.user_id, body.data.role_id, req.user!.userId);
    if (!out.ok) return reply.code(409).send({ error: out.error });
    return { ok: true };
  });

  app.post('/api/v1/roles/revoke', { preHandler: requireSession }, async (req, reply) => {
    const body = z.object({
      user_id: z.string().min(1),
      role_id: z.string().min(1),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'user_id and role_id are required' });

    const tenantId = req.user!.tenantId;
    const mine = await permissionsFor(tenantId, req.user!.userId);
    if (!mine.manage_roles) return reply.code(403).send({ error: 'your role does not allow managing access' });

    const removed = await revokeRole(tenantId, body.data.user_id, body.data.role_id);
    return { ok: true, removed };
  });

  // --------------------------------------------------------- analytics
  app.get('/api/v1/analytics', { preHandler: [requireSession, requireFeature('analytics')] }, async (req) => {
    const principals = req.principals?.principals ?? [];
    return corpusAnalytics(req.user!.tenantId, principals);
  });

  app.get('/api/v1/analytics/document/:id', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    // A malformed id should read as "not found", not blow up in SQL.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return reply.code(404).send({ error: 'not found, or not visible to you' });
    }
    const principals = req.principals?.principals ?? [];
    const out = await documentAnalytics(req.user!.tenantId, principals, id);
    if (!out) return reply.code(404).send({ error: 'not found, or not visible to you' });
    return out;
  });

  // ----------------------------------------------------- context window
  app.get('/api/v1/context', { preHandler: requireSession }, async (req, reply) => {
    const parsed = z.object({
      subject: z.string().min(2).max(200),
      limit: z.coerce.number().int().min(1).max(30).optional(),
    }).safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: 'subject is required' });

    return buildContextWindow({
      tenantId: req.user!.tenantId,
      userId: req.user!.userId,
      principals: req.principals?.principals ?? [],
      subject: parsed.data.subject,
      limit: parsed.data.limit,
    });
  });

  // -------------------------------------------------------- generation
  app.post('/api/v1/generate', { preHandler: requireSession }, async (req, reply) => {
    const parsed = z.object({
      title: z.string().min(1).max(120),
      body: z.string().min(1).max(200000),
      format: z.enum(['docx', 'xlsx', 'csv', 'md', 'txt', 'html']).optional(),
      prompt: z.string().max(2000).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'title and body are required' });

    const tenantId = req.user!.tenantId;
    const mine = await permissionsFor(tenantId, req.user!.userId);
    if (!mine.generate) return reply.code(403).send({ error: 'your role does not allow creating documents' });

    const result = await generateDocument({
      tenantId,
      userId: req.user!.userId,
      principals: req.principals?.principals ?? [],
      title: parsed.data.title,
      body: parsed.data.body,
      format: parsed.data.format,
      prompt: parsed.data.prompt,
    });
    return result;
  });

  app.get('/api/v1/generated', { preHandler: requireSession }, async (req) => {
    const items = await generatedList(req.user!.tenantId);
    return { items, output_dir: outputDir() };
  });
}
