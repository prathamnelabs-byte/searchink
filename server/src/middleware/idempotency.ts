/**
 * Idempotency for POSTs made with a key.
 *
 * A client that times out cannot tell whether its request landed. Without this,
 * retrying /ask bills the model twice and retrying /generate writes a duplicate
 * document. With it, the second request replays the first response.
 *
 * Only POST is covered — GET and DELETE are already safe to repeat — and only
 * when the caller sends `Idempotency-Key`, so nothing changes for callers that
 * do not opt in.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { query } from '../db.js';

const HEADER = 'idempotency-key';
const TTL_HOURS = 24;

interface Marked extends FastifyRequest {
  idempotencyReplayed?: boolean;
}

function keyOf(req: FastifyRequest): string | null {
  const raw = req.headers[HEADER];
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length < 8 || value.length > 200) return null;
  return value;
}

export async function installIdempotency(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', async (req: Marked, reply: FastifyReply) => {
    if (req.method !== 'POST') return;
    if (!req.apiKey) return;
    const idem = keyOf(req);
    if (!idem) return;

    const r = await query<{ status: number; body: string }>(
      `SELECT status, body FROM api_idempotency
        WHERE key_id = $1 AND idem_key = $2 AND created_at > now() - ($3 || ' hours')::interval`,
      [req.apiKey.id, idem, String(TTL_HOURS)],
    );
    const hit = r.rows[0];
    if (!hit) return;

    req.idempotencyReplayed = true;
    reply
      .code(hit.status)
      .header('content-type', 'application/json')
      .header('idempotent-replayed', 'true')
      .send(hit.body);
  });

  app.addHook('onSend', async (req: Marked, reply: FastifyReply, payload) => {
    if (req.method !== 'POST') return payload;
    if (!req.apiKey || req.idempotencyReplayed) return payload;
    const idem = keyOf(req);
    if (!idem) return payload;

    const status = reply.statusCode;
    // Only store outcomes worth replaying. A 500 may succeed on retry.
    if (status >= 500 || typeof payload !== 'string' || payload.length > 512 * 1024) return payload;

    try {
      await query(
        `INSERT INTO api_idempotency (key_id, idem_key, method, path, status, body)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (key_id, idem_key) DO NOTHING`,
        [req.apiKey.id, idem, req.method, (req.raw.url ?? '').split('?')[0], status, payload],
      );
      // Cheap sweep; keeps the table from growing without a scheduler.
      await query(
        `DELETE FROM api_idempotency WHERE created_at < now() - ($1 || ' hours')::interval`,
        [String(TTL_HOURS)],
      );
    } catch {
      // A storage failure must not fail the call the caller actually made.
    }
    return payload;
  });
}
