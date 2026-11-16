/**
 * API hardening: durable rate limiting, monthly quota, async jobs.
 *
 * The first version counted requests in memory, which reset on every restart and
 * could not survive more than one engine. Counting in Postgres makes the limit
 * part of the system of record, so a restart no longer hands out a fresh budget.
 */
export const up = (pgm) => {
  pgm.sql(`
    -- A fixed-window counter per key. One row per key per minute; the unique key
    -- makes the increment atomic, so two concurrent requests cannot both read 59.
    CREATE TABLE IF NOT EXISTS api_rate (
      key_id       uuid NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
      window_start timestamptz NOT NULL,
      count        int NOT NULL DEFAULT 0,
      PRIMARY KEY (key_id, window_start)
    );

    -- Optional monthly allowance. NULL means "no quota beyond the rate limit".
    ALTER TABLE api_keys
      ADD COLUMN IF NOT EXISTS monthly_quota int;

    -- Long-running asks: the caller gets an id back instead of holding a socket
    -- open for half a minute, and may nominate a URL to be told when it is done.
    CREATE TABLE IF NOT EXISTS api_jobs (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      key_id       uuid REFERENCES api_keys(id) ON DELETE SET NULL,
      user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      principals   text[] NOT NULL DEFAULT '{}',
      question     text NOT NULL,
      status       text NOT NULL DEFAULT 'queued',
      answer       text,
      evidence     jsonb,
      error        text,
      callback_url text,
      created_at   timestamptz NOT NULL DEFAULT now(),
      started_at   timestamptz,
      finished_at  timestamptz
    );

    CREATE INDEX IF NOT EXISTS api_jobs_status_idx ON api_jobs (status, created_at);
    CREATE INDEX IF NOT EXISTS api_jobs_tenant_idx ON api_jobs (tenant_id, created_at DESC);
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS api_jobs;
    ALTER TABLE api_keys DROP COLUMN IF EXISTS monthly_quota;
    DROP TABLE IF EXISTS api_rate;
  `);
};
