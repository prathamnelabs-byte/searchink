/**
 * Change-tracking endpoints: what changed across the connected sources.
 */
import type { FastifyInstance } from 'fastify';
import { requireSession } from '../middleware/requestContext.js';
import { readSession } from '../services/session.js';
import { captureDocumentChanges, listDocumentChanges } from '../services/documentChanges.js';
import { requireFeature } from '../services/access.js';

export async function auditChangeRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/document-changes', { preHandler: [requireSession, requireFeature('change_tracking')] }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const q = (req.query ?? {}) as { limit?: string; kind?: string };
    const limit = Number(q.limit ?? 100);
    const changes = await listDocumentChanges(user.tenantId, {
      limit: Number.isFinite(limit) ? limit : 100,
      kind: q.kind,
    });
    return { changes, count: changes.length };
  });

  app.post('/api/v1/document-changes/capture', { preHandler: requireSession }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    return captureDocumentChanges(user.tenantId);
  });
}
