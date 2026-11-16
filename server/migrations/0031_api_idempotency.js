/**
 * Idempotent writes.
 *
 * A caller that times out cannot tell whether the work happened, so it retries
 * — and without this table a retried /ask pays the model twice, while a retried
 * /generate writes the same document again. A stored response keyed by
 * (key, idempotency-key) turns the second request into the first one's answer.
 *
 * The row expires after 24 hours: long enough for any sane retry window, short
 * enough that the table does not need its own maintenance story.
 */
export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS api_idempotency (
      key_id     uuid        NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
      idem_key   text        NOT NULL,
      method     text        NOT NULL,
      path       text        NOT NULL,
      status     integer     NOT NULL,
      body       text        NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (key_id, idem_key)
    );

    CREATE INDEX IF NOT EXISTS api_idempotency_created_idx
      ON api_idempotency (created_at);
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS api_idempotency_created_idx;
    DROP TABLE IF EXISTS api_idempotency;
  `);
};
