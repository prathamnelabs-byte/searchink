/**
 * PostgreSQL access.
 *
 * A single pool is exported and shared. `withTransaction` is the only sanctioned
 * way to run more than one statement atomically.
 *
 * Note: setting `app.tenant_id` per transaction belongs to Phase 2 (task 2.4,
 * row-level security). It is deliberately NOT done here, because Phase 0 has no
 * RLS policies yet and a session variable nothing reads would be misleading.
 */
import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  // Indexing runs in the background and each file ingest issues several queries,
  // so a pool of 10 starved the interactive requests: /api/v1/sources began
  // answering 500 ("Connection terminated due to connection timeout") while a
  // scan was in flight, and the UI cards sat at "Loading..." forever.
  max: 24,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 20_000,
});

/**
 * ANN recall, set once per connection.
 *
 * pgvector's HNSW scan only ever considers `hnsw.ef_search` neighbours
 * (default 40) before handing rows back, so a `ORDER BY embedding <=> $1
 * LIMIT 1500` returned 55 rows and the vector arm silently contributed
 * nothing - search degraded to keyword-only while looking healthy.
 *
 * 1000 gives ~1400 candidates for the second phase, which is comfortably
 * more than the 200 results we return, at single-digit milliseconds on a
 * 22k-chunk index.
 *
 * That tuning was for 22k chunks. Once the mailbox landed the index passed
 * 118k chunks and ef_search=1000 became the slowest part of a search (~5s):
 * recall kept climbing while latency did too. Make it tunable and default to
 * a size-appropriate value - the ANN search should cost about what the corpus
 * needs, not what a much smaller one once needed.
 */
const EF_SEARCH = Math.max(40, Number(process.env.HNSW_EF_SEARCH ?? 300) || 300);
pool.on('connect', (client) => {
  void client.query(`SET hnsw.ef_search = ${EF_SEARCH}`).catch(() => {
    // A failed SET must never take the connection out of service; the
    // default of 40 still works, just with lower recall.
  });
});

// An idle client erroring (the database stopped) is emitted on the pool. Without
// a listener that becomes an uncaught exception and the process exits; with one it
// is a logged warning and the pool reconnects when the database returns.
pool.on('error', (err) => {
  console.warn('[searchink] database pool error (will retry):', err.message);
});

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params: unknown[] = [],
): Promise<pg.QueryResult<T>> {
  return pool.query<T>(text, params as never[]);
}

/**
 * Run a set of statements in one transaction; rolls back on any throw.
 *
 * `tenantId` is optional but should be supplied by anything that reads
 * tenant-scoped tables: it sets `app.tenant_id` for the transaction, which is
 * what the row-level security policies in migration 0004 read (task 2.4).
 */
export async function withTransaction<T>(
  fn: (client: pg.PoolClient) => Promise<T>,
  tenantId?: string,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (tenantId) await setTenant(client, tenantId);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * `set_config(..., is_local => true)` scopes the setting to the current
 * transaction, so it cannot leak to the next request that borrows this pooled
 * connection. A session-level SET here would be a cross-tenant bug waiting to
 * happen under concurrency.
 */
async function setTenant(client: pg.PoolClient, tenantId: string): Promise<void> {
  await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
}

/**
 * A single query run as a tenant, with RLS active (task 2.4).
 *
 * Used by the retrieval arms. Every read that touches documents, chunks or
 * acl_entries goes through here, so "did we remember the tenant?" is answered
 * by the function rather than by each call site.
 */
export async function queryAs<T extends pg.QueryResultRow = pg.QueryResultRow>(
  tenantId: string,
  text: string,
  params: unknown[] = [],
): Promise<pg.QueryResult<T>> {
  return withTransaction((client) => client.query<T>(text, params as never[]), tenantId);
}

/**
 * Task 0.8 requires /health to distinguish "database up" from "database down"
 * rather than hanging or crashing, so this never throws.
 */
export async function checkDatabase(): Promise<{ ok: boolean; error?: string }> {
  try {
    await pool.query('SELECT 1');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function closePool(): Promise<void> {
  await pool.end();
}
