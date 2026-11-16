/**
 * Embedding backfill (plan task 1.2 - "a backfill for existing rows").
 *
 * Fills chunks.embedding for any chunk that has none, and reports how many
 * provider calls it took. Running it twice performs no provider calls at all,
 * because chunks that already carry an embedding are not selected.
 *
 * Usage: npm run backfill
 */
import { closePool, query } from '../db.js';
import { backfillEmbeddings, embeddingStats, providerName, resetEmbeddingStats } from '../services/embeddings.js';

async function main(): Promise<void> {
  const tenant = await query<{ id: string }>(`SELECT id FROM tenants WHERE slug = $1`, [
    process.env.DEV_TENANT_SLUG ?? 'nelabs',
  ]);
  const tenantId = tenant.rows[0]?.id;
  if (!tenantId) {
    console.error('No tenant. Run `npm run seed` first.');
    process.exitCode = 1;
    return;
  }

  const pendingBefore = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM chunks WHERE embedding IS NULL AND tenant_id = $1`,
    [tenantId],
  );

  console.log(`\nembedding provider : ${providerName()}`);
  console.log(`chunks without an embedding: ${pendingBefore.rows[0]!.n}\n`);

  resetEmbeddingStats();
  const res = await backfillEmbeddings(tenantId);

  console.log(`  embedded ${res.chunksEmbedded} chunk(s) in ${res.batches} provider call(s)`);

  const pendingAfter = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM chunks WHERE embedding IS NULL AND tenant_id = $1`,
    [tenantId],
  );
  const total = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM chunks WHERE tenant_id = $1`,
    [tenantId],
  );
  console.log(`  chunks with an embedding: ${total.rows[0]!.n} total, ${pendingAfter.rows[0]!.n} still missing`);

  if (res.chunksEmbedded > 0) {
    console.log(
      `\n  run it again to confirm idempotency: it should report 0 embedded and 0 provider calls.`,
    );
  }
  console.log(`  provider calls this run: ${embeddingStats.calls}\n`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closePool());
