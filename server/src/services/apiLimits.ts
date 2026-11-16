/**
 * Rate limiting, monthly allowance and retention.
 *
 * The counter lives in Postgres rather than in the process: a restart must not
 * hand a caller a fresh budget, and a second engine must not mean double the
 * limit. The increment is a single atomic upsert, so concurrent requests cannot
 * both read the same count.
 */
import { query } from '../db.js';

export interface RateResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterS: number;
}

/**
 * Count one request against the key's current minute.
 *
 * Always records the attempt — including the one that is refused — because a
 * refused request is still evidence of the caller's pressure on the API.
 */
export async function consumeRate(keyId: string, limit: number): Promise<RateResult> {
  const r = await query<{ count: number }>(
    `INSERT INTO api_rate (key_id, window_start, count)
     VALUES ($1, date_trunc('minute', now()), 1)
     ON CONFLICT (key_id, window_start)
     DO UPDATE SET count = api_rate.count + 1
     RETURNING count`,
    [keyId],
  );
  const used = Number(r.rows[0]?.count ?? 1);
  return {
    allowed: used <= limit,
    limit,
    remaining: Math.max(0, limit - used),
    // The window ends at the next whole minute.
    retryAfterS: Math.max(1, 60 - new Date().getSeconds()),
  };
}

/** Calls this key has made since the first of the month. */
export async function monthToDateCalls(keyId: string): Promise<number> {
  const r = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM api_calls
      WHERE key_id = $1 AND created_at >= date_trunc('month', now())`,
    [keyId],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * Delete records older than the retention window.
 *
 * An audit trail that grows forever is a liability, not an asset: it eventually
 * fills the disk that the index needs, on a machine that is already tight on
 * memory. Ninety days is the default and is configurable.
 */
export async function pruneOldRecords(days = Number(process.env.API_AUDIT_RETENTION_DAYS ?? 90)): Promise<{ calls: number; windows: number }> {
  const keep = Math.max(1, days);
  const calls = await query(
    `DELETE FROM api_calls WHERE created_at < now() - ($1::int || ' days')::interval`,
    [keep],
  );
  const windows = await query(
    `DELETE FROM api_rate WHERE window_start < now() - interval '1 day'`,
  );
  return { calls: calls.rowCount ?? 0, windows: windows.rowCount ?? 0 };
}

/** Runs the cleanup now and then once a day for as long as the process lives. */
export function startRetentionLoop(log: (msg: string) => void): NodeJS.Timeout {
  const run = () => {
    void pruneOldRecords()
      .then((r) => {
        if (r.calls || r.windows) log(`api retention: removed ${r.calls} calls, ${r.windows} rate windows`);
      })
      .catch((e) => log(`api retention failed: ${e?.message ?? e}`));
  };
  // Shortly after boot, then daily. Not at boot-blocking time: the index warm-up
  // matters more than housekeeping.
  setTimeout(run, 60_000);
  const timer = setInterval(run, 24 * 60 * 60 * 1000);
  timer.unref?.();
  return timer;
}
