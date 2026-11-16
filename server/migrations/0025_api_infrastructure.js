/**
 * API infrastructure: what a key may do, how long it lives, and what it did.
 *
 * A key used to be all-or-nothing and to live forever, with no record of its use.
 * That is fine for a demo and unacceptable for a customer, so:
 *   - `scopes` limits a key to the endpoints it was issued for
 *   - `expires_at` lets a key lapse without anyone remembering to revoke it
 *   - `api_calls` records every call made with a key, so "what did this agent
 *     read?" has an answer
 */
export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE api_keys
      ADD COLUMN IF NOT EXISTS scopes text[] NOT NULL
        DEFAULT ARRAY['ask','search','context','departments']::text[];

    ALTER TABLE api_keys
      ADD COLUMN IF NOT EXISTS expires_at timestamptz;

    CREATE TABLE IF NOT EXISTS api_calls (
      id          bigserial PRIMARY KEY,
      tenant_id   uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      key_id      uuid REFERENCES api_keys(id) ON DELETE SET NULL,
      method      text NOT NULL,
      path        text NOT NULL,
      status      int  NOT NULL,
      duration_ms int  NOT NULL,
      created_at  timestamptz NOT NULL DEFAULT now()
    );

    CREATE INDEX IF NOT EXISTS api_calls_key_time_idx
      ON api_calls (key_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS api_calls_tenant_time_idx
      ON api_calls (tenant_id, created_at DESC);
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS api_calls;
    ALTER TABLE api_keys DROP COLUMN IF EXISTS expires_at;
    ALTER TABLE api_keys DROP COLUMN IF EXISTS scopes;
  `);
};
