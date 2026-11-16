/**
 * Task 0.8 - GET /health
 *
 * Done when: returns db:'ok' with Postgres up, and db:'error' with it stopped.
 * The plan is explicit that these two states must be distinguishable rather
 * than one hanging or crashing, so the check never throws.
 */
import type { FastifyInstance } from 'fastify';
import { checkDatabase } from '../db.js';

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/health', async (_req, reply) => {
    const db = await checkDatabase();
    const body = {
      status: db.ok ? 'ok' : 'degraded',
      db: db.ok ? 'ok' : 'error',
      version: process.env.npm_package_version ?? '0.1.0',
      uptime_s: Math.round(process.uptime()),
      ...(db.ok ? {} : { db_error: db.error }),
    };
    // 503 when the database is unreachable: a health check that returns 200
    // while the system cannot serve is worse than no health check.
    return reply.code(db.ok ? 200 : 503).send(body);
  });
}
