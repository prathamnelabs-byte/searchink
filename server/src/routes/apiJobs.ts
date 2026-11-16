/**
 * Hand a question over and collect the answer later.
 *
 * `POST /api/v1/ask` blocks for the length of a model call. That is acceptable
 * for an interactive tool and wrong for a background agent, so this pair exists:
 * submit, get an id, poll — or nominate a callback URL and be told.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireSession } from '../middleware/requestContext.js';
import { createJob, getJob } from '../services/apiJobs.js';

export async function apiJobRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/v1/ask/async', { preHandler: requireSession }, async (req, reply) => {
    const user = req.user;
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });

    const body = z.object({
      question: z.string().min(2).max(1000),
      callback_url: z.string().url().max(500).optional(),
    }).safeParse(req.body ?? {});
    if (!body.success) {
      return reply.code(400).send({ error: 'question is required' });
    }

    const job = await createJob({
      tenantId: user.tenantId,
      keyId: req.apiKey?.id ?? null,
      userId: user.userId,
      principals: req.principals?.principals ?? [],
      question: body.data.question,
      callbackUrl: body.data.callback_url ?? null,
    });

    return reply.code(202).send({
      job_id: job.id,
      status: job.status,
      poll: `/api/v1/jobs/${job.id}`,
      created_at: job.created_at,
    });
  });

  app.get('/api/v1/jobs/:id', { preHandler: requireSession }, async (req, reply) => {
    const user = req.user;
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };
    const job = await getJob(user.tenantId, id);
    if (!job) return reply.code(404).send({ error: 'not_found' });
    return {
      job_id: job.id,
      status: job.status,
      question: job.question,
      answer: job.answer,
      evidence: job.evidence ?? [],
      error: job.error,
      created_at: job.created_at,
      finished_at: job.finished_at,
    };
  });
}
