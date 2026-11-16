/**
 * Department endpoints.
 *
 * The picker and the browse page read from `departments`, not from folder
 * prefixes, so a document at the root of Desktop is as categorised as one in a
 * folder named after a team. A person's choice is the only authority that can
 * change another person's choice - reclassification is skipped for those rows.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireSession } from '../middleware/requestContext.js';
import {
  backfillDepartments,
  departmentsList,
  documentsInDepartment,
  setDepartmentManual,
} from '../services/departments.js';

const ManualBody = z.object({ name: z.string().min(1).max(80) });

export async function departmentRoutes(app: FastifyInstance): Promise<void> {
  /** Every department with a live count of what is actually indexed. */
  app.get('/api/v1/departments', { preHandler: requireSession }, async (req) => {
    const list = await departmentsList(req.user!.tenantId);
    return { departments: list, total_documents: list.reduce((a, d) => a + d.documents, 0) };
  });

  /** Everything in one department, grouped by the folder it lives in. */
  app.get('/api/v1/departments/:slug/documents', { preHandler: requireSession }, async (req, reply) => {
    const { slug } = req.params as { slug: string };
    const q = req.query as { limit?: string; offset?: string };
    const out = await documentsInDepartment(req.user!.tenantId, slug, {
      limit: Math.min(Number(q.limit ?? 200) || 200, 500),
      offset: Number(q.offset ?? 0) || 0,
    });
    if (!out.department) return reply.code(404).send({ error: 'department_not_found', detail: slug });
    return out;
  });

  /** A person assigning a department. Survives every future re-inference. */
  app.patch('/api/v1/documents/:id/department', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = ManualBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body' });
    const out = await setDepartmentManual(req.user!.tenantId, id, parsed.data.name);
    if (!out) return reply.code(404).send({ error: 'document_not_found' });
    return { ...out, note: 'Your choice sticks - it will not be re-inferred.' };
  });

  /** Classify everything already indexed. Skips documents a person decided about. */
  app.post('/api/v1/departments/backfill', { preHandler: requireSession }, async (req) => {
    const r = await backfillDepartments(req.user!.tenantId);
    return { ...r, note: 'Classified by folder name first, then the document\'s own text.' };
  });
}
