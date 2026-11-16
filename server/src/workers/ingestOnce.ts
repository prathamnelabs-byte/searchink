/**
 * The ingest worker entry point (task 0.12).
 *
 * Run with `npm run ingest`. It lists changes from the filesystem adapter and
 * ingests each one, printing the status transition so the plan's verify is
 * directly observable:
 *
 *   drop a .md file and watch status move pending -> indexed in the database
 *
 * Phase 0 runs this on demand. Phase 1 (task 1.1/20.1) puts it behind the
 * pg-boss queue with claim/retry semantics; the ingest function itself does not
 * change, which is why the queue is not built yet.
 */
import { config } from '../config.js';
import { closePool, query } from '../db.js';
import { FilesystemAdapter } from '../services/adapters/filesystem.js';
import { ingestDocument } from '../services/ingest.js';

async function main(): Promise<void> {
  const adapter = new FilesystemAdapter({ root: config.WATCH_DIR });

  const tenant = await query<{ id: string; slug: string }>(
    `SELECT id, slug FROM tenants WHERE slug = $1`,
    [config.DEV_TENANT_SLUG],
  );
  const t = tenant.rows[0];
  if (!t) {
    console.error(`No tenant "${config.DEV_TENANT_SLUG}". Run \`npm run seed\` first.`);
    process.exitCode = 1;
    return;
  }

  const owner = await query<{ id: string }>(
    `SELECT id FROM users WHERE tenant_id = $1 AND email = $2`,
    [t.id, config.DEV_USER_EMAIL],
  );
  const ownerId = owner.rows[0]?.id ?? null;

  const force = process.argv.includes('--force');
  const changes = await adapter.listChanges(null);
  console.log(`watching ${config.WATCH_DIR}`);
  console.log(`found ${changes.added.length} file(s)${force ? ' (forced re-chunk)' : ''}\n`);

  let indexed = 0;
  let failed = 0;
  let skipped = 0;

  for (const doc of changes.added) {
    const result = await ingestDocument(t.id, adapter.name, doc, ownerId, { force });
    const label = `${doc.path}`.padEnd(48);
    if (result.status === 'indexed') indexed += 1;
    else if (result.status === 'failed') failed += 1;
    else skipped += 1;
    const detail =
      result.status === 'failed'
        ? `  <- ${result.reason}`
        : result.status === 'indexed'
          ? `  (${result.chunks} chunks)`
          : '  (unchanged)';
    console.log(`  pending -> ${result.status.padEnd(8)} ${label}${detail}`);
  }

  console.log(`\nindexed ${indexed}, failed ${failed}, skipped ${skipped}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closePool());
