/**
 * Frequency-based refresh.
 *
 * The scheduler already ran one pass over every source every seven minutes.
 * That is the wrong shape for real sources: a folder that changes hourly and an
 * archive that changes twice a year want different intervals, and refreshing
 * the archive every seven minutes is wasted work that also competes with
 * interactive search for the database.
 *
 * This gives each source its own interval and its own mode, and records every
 * run so "when did this last refresh and what did it find" is answerable.
 *
 * Modes:
 *   'scan'  - re-read the source (the existing behaviour, now per-source)
 *   'pause' - never refresh on a schedule; manual only
 *
 * Refresh is conservative: a source is only refreshed when its interval has
 * genuinely elapsed, and a failure is recorded rather than retried in a tight
 * loop, so one unreachable network share cannot occupy the scheduler.
 */
import { queryAs } from '../db.js';
import { scanLocalRoot } from './localRoots.js';

export interface SourceRefresh {
  id: string;
  label: string;
  kind: string;
  root_path: string | null;
  status: string;
  refresh_interval_minutes: number;
  refresh_mode: string;
  last_refresh_at: string | null;
  last_scan_at: string | null;
  file_count: number;
  due: boolean;
  next_due_at: string | null;
}

/** Set one source's interval and mode. */
export async function setSourceRefresh(
  tenantId: string, sourceId: string, minutes: number, mode: 'scan' | 'pause',
) {
  const safeMinutes = Math.max(1, Math.min(10080, Math.round(minutes)));
  const res = await queryAs(
    tenantId,
    `UPDATE file_sources
        SET refresh_interval_minutes = $3, refresh_mode = $4
      WHERE tenant_id = $1 AND id = $2`,
    [tenantId, sourceId, safeMinutes, mode],
  );
  return { updated: res.rowCount ?? 0, interval_minutes: safeMinutes, mode };
}

/** Every source with its schedule and whether it is currently due. */
export async function listSourceRefresh(tenantId: string): Promise<SourceRefresh[]> {
  const res = await queryAs<SourceRefresh>(
    tenantId,
    `SELECT id::text, label, kind, root_path, status,
            coalesce(refresh_interval_minutes, 7) AS refresh_interval_minutes,
            coalesce(refresh_mode, 'scan') AS refresh_mode,
            last_refresh_at, last_scan_at, coalesce(file_count, 0) AS file_count,
            (last_refresh_at IS NULL
             OR last_refresh_at + (coalesce(refresh_interval_minutes, 7)::text || ' minutes')::interval <= now())
              AS due,
            (last_refresh_at + (coalesce(refresh_interval_minutes, 7)::text || ' minutes')::interval)::text
              AS next_due_at
       FROM file_sources
      WHERE tenant_id = $1 AND kind = 'local'
      ORDER BY label`,
    [tenantId],
  );
  return res.rows.map((r) => ({ ...r, file_count: Number(r.file_count), due: !!r.due }));
}

/** The last few runs for one source, newest first. */
export async function refreshHistory(tenantId: string, sourceId: string, limit = 20) {
  const res = await queryAs<{
    started_at: string; finished_at: string | null; indexed: number;
    skipped: number; failed: number; status: string; detail: string | null;
  }>(
    tenantId,
    `SELECT started_at, finished_at, indexed, skipped, failed, status, detail
       FROM refresh_runs
      WHERE tenant_id = $1 AND source_id = $2
      ORDER BY started_at DESC LIMIT $3`,
    [tenantId, sourceId, limit],
  );
  return res.rows;
}

/**
 * Refresh every source whose interval has elapsed. Called by the scheduler tick.
 *
 * Iterates tenants, then their sources. Passing a placeholder tenant id to a
 * source listing looked plausible but that listing filters on it, so the pass
 * matched nothing and the whole feature was silently inert - invisible, because
 * "no sources are due" and "no sources were found" produced the same summary.
 */
export async function runDueRefreshes(): Promise<{
  checked: number;
  refreshed: number;
  results: Array<{ label: string; indexed: number; failed: number; error?: string }>;
}> {
  const tenants = await queryAs<{ id: string }>(
    '00000000-0000-0000-0000-000000000000',
    'SELECT id::text FROM tenants',
  ).catch(() => ({ rows: [] as { id: string }[] }));

  const results: Array<{ label: string; indexed: number; failed: number; error?: string }> = [];
  let checked = 0;
  let refreshed = 0;

  for (const t of tenants.rows) {
    checked++;

    const due = await queryAs<{ id: string; label: string; root_path: string | null }>(
      t.id,
      `SELECT id::text, label, root_path
         FROM file_sources
        WHERE tenant_id = $1
          AND kind = 'local'
          AND status IN ('active', 'scanning')
          AND root_path IS NOT NULL
          AND coalesce(refresh_mode, 'scan') <> 'pause'
          AND (last_refresh_at IS NULL
               OR last_refresh_at + (coalesce(refresh_interval_minutes, 7)::text || ' minutes')::interval <= now())`,
      [t.id],
    );

    for (const s of due.rows) {
      const run = await queryAs<{ id: string }>(
        t.id,
        `INSERT INTO refresh_runs (tenant_id, source_id, status) VALUES ($1, $2, 'running') RETURNING id`,
        [t.id, s.id],
      );
      const runId = run.rows[0]!.id;

      try {
        const scan = await scanLocalRoot(t.id, s.id);
        await queryAs(
          t.id,
          `UPDATE refresh_runs
              SET finished_at = now(), indexed = $3, skipped = $4, failed = $5, status = 'ok', detail = $6
            WHERE tenant_id = $1 AND id = $2`,
          [t.id, runId, scan.indexed, scan.skipped, scan.failed,
           scan.errors.slice(0, 2).join(' | ') || null],
        );
        await queryAs(
          t.id,
          'UPDATE file_sources SET last_refresh_at = now() WHERE tenant_id = $1 AND id = $2',
          [t.id, s.id],
        );
        results.push({ label: s.label, indexed: scan.indexed, failed: scan.failed });
        refreshed++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await queryAs(
          t.id,
          `UPDATE refresh_runs SET finished_at = now(), status = 'failed', detail = $3
            WHERE tenant_id = $1 AND id = $2`,
          [t.id, runId, msg.slice(0, 300)],
        );
        // last_refresh_at is deliberately NOT advanced on failure, so the source
        // stays due and is retried on the next tick rather than waiting a whole
        // interval for a transient error.
        results.push({ label: s.label, indexed: 0, failed: 0, error: msg.slice(0, 160) });
      }
    }
  }

  return { checked, refreshed, results };
}
