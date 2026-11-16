/**
 * Dashboard endpoints: the shell the image asks for, on real data.
 *
 *   GET    /api/v1/workspace          tenant + connector chips + totals
 *   GET    /api/v1/recent-searches    my own recent queries (clearable)
 *   DELETE /api/v1/recent-searches
 *   GET    /api/v1/suggestions        starter questions the corpus can answer
 *   GET    /api/v1/pins               pinned folders + files, with live counts
 *   POST   /api/v1/pins               pin a folder (prefix) or a document
 *   DELETE /api/v1/pins/:id
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireSession } from '../middleware/requestContext.js';
import {
  addPin, clearRecentSearches, departments, listPins, recentSearches, removePin, suggestions, workspaceSummary,
} from '../services/dashboard.js';

const PinBody = z.object({
  kind: z.enum(['folder', 'file']),
  label: z.string().min(1).max(120),
  folder_prefix: z.string().min(1).max(400).optional(),
  document_id: z.string().uuid().optional(),
});

export async function dashboardRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/workspace', { preHandler: requireSession }, async (req) => {
    return workspaceSummary(req.user!.tenantId);
  });

  // GET /api/v1/departments lives in routes/departments.ts, where the browse,
  // manual-assign and backfill endpoints live; it returns the same
  // { departments: [...] } shape plus the source each label came from.

  app.get('/api/v1/suggestions', { preHandler: requireSession }, async (req) => {
    const q = req.query as { limit?: string };
    const limit = Math.min(Number(q.limit ?? 6) || 6, 12);
    return { suggestions: await suggestions(req.user!.tenantId, limit) };
  });

  app.get('/api/v1/recent-searches', { preHandler: requireSession }, async (req) => {
    const q = req.query as { limit?: string };
    const limit = Math.min(Number(q.limit ?? 8) || 8, 20);
    return { recent: await recentSearches(req.user!.tenantId, req.user!.userId, limit) };
  });

  app.delete('/api/v1/recent-searches', { preHandler: requireSession }, async (req) => {
    const removed = await clearRecentSearches(req.user!.tenantId, req.user!.userId);
    return { cleared: removed };
  });

  app.get('/api/v1/pins', { preHandler: requireSession }, async (req) => {
    return listPins(req.user!.tenantId, req.user!.userId);
  });

  app.post('/api/v1/pins', { preHandler: requireSession }, async (req, reply) => {
    const parsed = PinBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_body', detail: parsed.error.issues.map((i) => i.message).join('; ') });
    }
    const b = parsed.data;
    if (b.kind === 'folder' && !b.folder_prefix) return reply.code(400).send({ error: 'folder_prefix_required' });
    if (b.kind === 'file' && !b.document_id) return reply.code(400).send({ error: 'document_id_required' });
    const pin = await addPin({
      tenantId: req.user!.tenantId, userId: req.user!.userId,
      kind: b.kind, label: b.label, folderPrefix: b.folder_prefix ?? null, documentId: b.document_id ?? null,
    });
    return reply.code(201).send({ pin });
  });

  app.delete('/api/v1/pins/:id', { preHandler: requireSession }, async (req) => {
    const { id } = req.params as { id: string };
    const removed = await removePin(req.user!.tenantId, req.user!.userId, id);
    return { removed };
  });
}
