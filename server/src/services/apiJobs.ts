/**
 * Long-running asks as jobs.
 *
 * An answer takes twenty to forty seconds. Holding an HTTP connection open that
 * long is fine for a demo and hostile to a real integration, so a caller can hand
 * the question over, get an id immediately, poll for the result, or nominate a URL
 * to be told when it is ready.
 *
 * The worker is in-process and claims rows with SKIP LOCKED, so two workers (or a
 * restart mid-flight) cannot process the same job twice.
 */
import crypto from 'node:crypto';
import { query } from '../db.js';

export interface JobRow {
  id: string;
  key_id: string | null;
  status: 'queued' | 'running' | 'done' | 'failed';
  question: string;
  answer: string | null;
  evidence: unknown;
  error: string | null;
  callback_url: string | null;
  created_at: string;
  finished_at: string | null;
}

export async function createJob(input: {
  tenantId: string;
  keyId: string | null;
  userId: string;
  principals: string[];
  question: string;
  callbackUrl?: string | null;
}): Promise<{ id: string; status: string; created_at: string }> {
  const r = await query<{ id: string; status: string; created_at: string }>(
    `INSERT INTO api_jobs (tenant_id, key_id, user_id, principals, question, callback_url)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, status, created_at`,
    [input.tenantId, input.keyId, input.userId, input.principals, input.question, input.callbackUrl ?? null],
  );
  return r.rows[0]!;
}

/** Claims the oldest queued job, atomically. Returns null when the queue is empty. */
export async function claimNextJob(): Promise<(JobRow & { tenant_id: string; user_id: string; principals: string[] }) | null> {
  const r = await query<JobRow & { tenant_id: string; user_id: string; principals: string[] }>(
    `UPDATE api_jobs SET status = 'running', started_at = now()
      WHERE id = (
        SELECT id FROM api_jobs
         WHERE status = 'queued'
         ORDER BY created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1
      )
      RETURNING id, key_id, status, question, answer, evidence, error, callback_url,
                created_at, finished_at, tenant_id, user_id, principals`,
  );
  return r.rows[0] ?? null;
}

export async function finishJob(id: string, answer: string, evidence: unknown): Promise<void> {
  await query(
    `UPDATE api_jobs
        SET status = 'done', answer = $2, evidence = $3::jsonb, finished_at = now()
      WHERE id = $1`,
    [id, answer, JSON.stringify(evidence ?? [])],
  );
}

export async function failJob(id: string, message: string): Promise<void> {
  await query(
    `UPDATE api_jobs SET status = 'failed', error = $2, finished_at = now() WHERE id = $1`,
    [id, message.slice(0, 500)],
  );
}

export async function getJob(tenantId: string, id: string): Promise<JobRow | null> {
  const r = await query<JobRow>(
    `SELECT id, status, question, answer, evidence, error, callback_url, created_at, finished_at
       FROM api_jobs WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id],
  );
  return r.rows[0] ?? null;
}

/**
 * Tell the caller the job is done.
 *
 * Failure here is logged and ignored: the result is already stored and pollable,
 * and a broken endpoint belonging to someone else must not fail our worker.
 */
export async function deliverCallback(
  url: string,
  payload: unknown,
  log: (m: string) => void,
  secret?: string | null,
): Promise<void> {
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      log(`callback rejected (scheme): ${url}`);
      return;
    }
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'SearchInk-Webhook/1',
    };
    // Stripe-style signature: the timestamp is inside the signed string, so a
    // replayed body is detectable. Receivers should reject anything older than a
    // couple of minutes and compare in constant time.
    if (secret) {
      const t = Math.floor(Date.now() / 1000);
      const mac = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
      headers['x-searchink-signature'] = `t=${t},v1=${mac}`;
    }

    const res = await fetch(parsed, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(10_000),
    });
    log(`callback ${parsed.host} -> ${res.status}`);
  } catch (e) {
    log(`callback failed: ${(e as Error).message}`);
  }
}

/**
 * Put jobs left mid-flight back in the queue.
 *
 * A worker that dies between claiming and finishing leaves the row 'running'
 * forever. Nothing else would ever pick it up, so at startup anything that has
 * been running for longer than a model call is treated as abandoned.
 */
export async function requeueStale(olderThanMinutes = 10): Promise<number> {
  const r = await query(
    `UPDATE api_jobs
        SET status = 'queued', started_at = NULL
      WHERE status = 'running'
        AND started_at < now() - ($1::int || ' minutes')::interval`,
    [Math.max(1, olderThanMinutes)],
  );
  return r.rowCount ?? 0;
}
