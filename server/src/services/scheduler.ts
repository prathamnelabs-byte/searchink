/**
 * Periodic indexing.
 *
 * The watcher handles "a file changed while the app is open". This handles
 * everything it cannot: files added while the app was closed, a network share
 * that was unreachable, a Drive item that changed with nobody searching. A pass
 * every few minutes keeps the index current without the user thinking about it.
 *
 * Passes never overlap (a slow scan must not stack), and they honour source
 * state: paused and disconnected folders are skipped, exactly as the watcher does.
 */
import type { FastifyInstance } from 'fastify';
import { query, queryAs } from '../db.js';
import { captureDocumentChanges } from './documentChanges.js';
import { config } from '../config.js';
import { scanLocalRoot } from './localRoots.js';
import { syncDriveFiles } from './driveSync.js';
import { driveConfigured } from './driveSearch.js';
import { runDueDeliveries } from './deliveries.js';
import { runDueRefreshes } from './refresh.js';
import { syncWhatsApp } from './whatsapp.js';
import { syncGmail } from './gmailSync.js';
import { getAccount } from './oauth.js';
import { syncVolumes } from './volumes.js';

export interface IndexPassSummary {
  started_at: string;
  took_ms: number;
  local: Array<{ label: string; indexed: number; skipped: number; failed?: string }>;
  drive: { synced: number; added: number; updated: number; removed: number } | null;
  error?: string;
}

/**
 * One indexing pass over every tenant's sources.
 *
 * Scans are incremental - the adapter hashes content and unchanged files are
 * skipped - so a pass over a settled folder is cheap enough to run often.
 */
export async function runIndexPass(onlyTenantId?: string): Promise<IndexPassSummary> {
  const started = Date.now();
  const summary: IndexPassSummary = { started_at: new Date().toISOString(), took_ms: 0, local: [], drive: null };

  const tenants = await queryAs<{ id: string }>(
    onlyTenantId ?? '00000000-0000-0000-0000-000000000000',
    onlyTenantId
      ? `SELECT id::text FROM tenants WHERE id = $1`
      : `SELECT id::text FROM tenants`,
    onlyTenantId ? [onlyTenantId] : [],
  ).catch(() => ({ rows: [] as { id: string }[] }));

  for (const t of tenants.rows) {
    const sources = await queryAs<{ id: string; label: string }>(
      t.id,
      `SELECT id::text, label FROM file_sources
        WHERE tenant_id = $1 AND kind = 'local' AND status IN ('active','scanning') AND root_path IS NOT NULL`,
      [t.id],
    ).catch(() => ({ rows: [] as { id: string; label: string }[] }));

    for (const s of sources.rows) {
      try {
        const r = await scanLocalRoot(t.id, s.id);
        summary.local.push({ label: s.label, indexed: r.indexed, skipped: r.skipped });
      } catch (err) {
        summary.local.push({ label: s.label, indexed: 0, skipped: 0, failed: (err as Error).message.slice(0, 160) });
      }
    }

    if (driveConfigured()) {
      try {
        const d = await syncDriveFiles({ tenantId: t.id });
        if (d) summary.drive = { synced: d.synced, added: d.added, updated: d.updated, removed: d.removed };
      } catch {
        // an unreachable or unconnected Drive is not an index failure
      }
    }
  }

  summary.took_ms = Date.now() - started;
  return summary;
}

/** Guards against two passes running at once (timer + an on-demand run). */
let passInFlight: Promise<IndexPassSummary> | null = null;

export function indexPassRunning(): boolean {
  return passInFlight !== null;
}

/**
 * Run a pass unless one is already running, in which case the caller is handed
 * the running one - two passes over the same folders would fight over the DB and
 * duplicate work.
 */
export function runIndexPassShared(onlyTenantId?: string): Promise<IndexPassSummary> {
  if (passInFlight) return passInFlight;
  passInFlight = runIndexPass(onlyTenantId).finally(() => { passInFlight = null; });
  return passInFlight;
}

/** Start the recurring pass. Returns the handle so tests can stop it. */
export function startIndexScheduler(app: FastifyInstance): NodeJS.Timeout {
  const minutes = Math.max(1, config.INDEX_INTERVAL_MINUTES);
  let running = false;

  // A scan killed mid-flight (restart, crash, laptop sleep) leaves its source at
  // 'scanning' forever, and the pass only picks up 'active' ones - so it would
  // never finish. Reset them first, then let the pass do the work.
  void queryAs('00000000-0000-0000-0000-000000000000',
    `UPDATE file_sources SET status = 'active'
      WHERE kind = 'local' AND status = 'scanning' AND root_path IS NOT NULL`,
  ).then((r) => {
    if (r.rowCount) app.log.info({ resumed: r.rowCount }, 'resumed interrupted scans');
  }).catch(() => undefined);

  const tick = async (why: string) => {
    if (running) return;
    running = true;
    try {
      const summary = await runIndexPassShared();
      const files = summary.local.reduce((n, l) => n + l.indexed, 0);
      // Diff the corpus right after the scan: this is what turns a rename or a
      // move into a visible entry instead of silence.
      try {
        const tenants = await query<{ id: string }>('SELECT id FROM tenants');
        for (const t of tenants.rows) await captureDocumentChanges(t.id);
      } catch (err) {
        app.log.warn({ err: (err as Error).message }, 'change capture failed');
      }
      app.log.info(
        { why, files_indexed: files, local: summary.local.length, drive: summary.drive, took_ms: summary.took_ms },
        'index pass complete',
      );
    } catch (err) {
      app.log.warn({ err: (err as Error).message }, 'index pass failed');
    } finally {
      running = false;
    }
  };

  /**
   * A faster timer for the two things that are time-sensitive rather than
   * throughput-sensitive: a scheduled share must go out near its time, and a
   * source refresh must respect its own interval. Both are cheap when nothing
   * is due - they are a handful of indexed reads.
   */
  const minuteTick = async () => {
    try {
      const deliveries = await runDueDeliveries();
      if (deliveries.ran > 0) {
        app.log.info({ ran: deliveries.ran, results: deliveries.results }, 'scheduled deliveries processed');
      }
    } catch (err) {
      app.log.warn({ err: (err as Error).message }, 'delivery tick failed');
    }
    try {
      const refresh = await runDueRefreshes();
      if (refresh.refreshed > 0) {
        app.log.info({ refreshed: refresh.refreshed, results: refresh.results }, 'source refresh pass complete');
      }
    } catch (err) {
      app.log.warn({ err: (err as Error).message }, 'refresh tick failed');
    }
    // Removable storage: notice a device plugged in or pulled out. Cheap - one
    // PowerShell query and a handful of indexed writes - and it is what turns an
    // unplug into 'offline' rather than into vanished documents.
    try {
      const mounted = await syncVolumes('00000000-0000-0000-0000-000000000000');
      app.log.debug?.({ volumes: mounted.length }, 'volume scan complete');
    } catch {
      // Volume detection is unavailable on some hosts; search must not care.
    }
  };

  /**
   * Real-time mail. A 30-second poll of Gmail's history endpoint picks up new
   * messages as they land. Kept off the minute tick so "real time" is actually
   * real time rather than up to a minute late, and guarded so a slow sync cannot
   * stack up behind itself.
   */
  let mailInFlight = false;
  const mailTick = async () => {
    if (mailInFlight) return;
    mailInFlight = true;
    try {
      const tenants = await queryAs<{ id: string }>(
        '00000000-0000-0000-0000-000000000000',
        `SELECT DISTINCT c.tenant_id::text AS id
           FROM connector_accounts c
          WHERE c.connector = 'gmail' AND c.status = 'active'`,
      ).catch(() => ({ rows: [] as { id: string }[] }));

      for (const t of tenants.rows) {
        const acct = await getAccount(t.id, 'gmail').catch(() => null);
        if (!acct) continue;
        const r = await syncGmail(t.id);
        if (r.indexed > 0) {
          app.log.info({ tenant: t.id, indexed: r.indexed, threads: r.threads }, 'new mail indexed');
        }
        if (r.errors.length) app.log.warn({ tenant: t.id, errors: r.errors }, 'mail sync issue');
      }
    } catch (err) {
      app.log.warn({ err: (err as Error).message }, 'mail tick failed');
    } finally {
      mailInFlight = false;
    }
  };

  let whatsInFlight = false;
  const whatsTick = async (): Promise<void> => {
    if (whatsInFlight) return;
    whatsInFlight = true;
    try {
      // Every tenant is considered: the messaging connector owns no file source
      // and may not have an account row yet, so keying the work list on
      // connector_accounts meant the pass silently examined nothing.
      const tenants = await queryAs<{ id: string }>(
        '00000000-0000-0000-0000-000000000000',
        `SELECT id::text AS id FROM tenants`,
      ).catch(() => ({ rows: [] as { id: string }[] }));

      for (const t of tenants.rows) {
        const r = await syncWhatsApp(t.id);
        if (r.indexed > 0) {
          app.log.info({ tenant: t.id, indexed: r.indexed }, 'new whatsapp messages indexed');
        } else if (r.error) {
          app.log.warn({ tenant: t.id, error: r.error }, 'whatsapp sync issue');
        }
      }
    } catch (err) {
      app.log.warn({ err: (err as Error).message }, 'whatsapp tick failed');
    } finally {
      whatsInFlight = false;
    }
  };

  const clock = setInterval(() => void minuteTick(), 60 * 1000);
  clock.unref?.();

  const mail = setInterval(() => void mailTick(), 30 * 1000);
  mail.unref?.();
  // First poll shortly after boot, once the server is serving.
  const mailFirst = setTimeout(() => void mailTick(), 20 * 1000);
  mailFirst.unref?.();

  // WhatsApp is a live conversation surface, so it polls far faster than mail:
  // a chat message the user is actively waiting for should not sit unindexed
  // for half a minute. The probe inside syncWhatsApp is skipped cheaply when no
  // bridge is configured, and nothing is read while it is unpaired.
  const whats = setInterval(() => void whatsTick(), 10 * 1000);
  whats.unref?.();
  const whatsFirst = setTimeout(() => void whatsTick(), 8 * 1000);
  whatsFirst.unref?.();

  const timer = setInterval(() => void tick('scheduled'), minutes * 60 * 1000);
  // a first pass shortly after boot, so a fresh start reflects the disk
  const first = setTimeout(() => void tick('startup'), 45 * 1000);
  timer.unref?.();
  first.unref?.();
  app.log.info({ every_minutes: minutes }, 'periodic indexing scheduled');
  return timer;
}
