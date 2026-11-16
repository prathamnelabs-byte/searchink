/**
 * Which agent made the call.
 *
 * A key name is not enough once a workspace has several agents: "Claude" and
 * "ChatGPT" share a workspace and the activity view has to tell them apart. The
 * client is taken from an explicit header where the client sets one, and from the
 * User-Agent otherwise, so even a curl script is identifiable.
 */
export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE api_calls
      ADD COLUMN IF NOT EXISTS client text NOT NULL DEFAULT 'unknown';

    CREATE INDEX IF NOT EXISTS api_calls_client_idx
      ON api_calls (tenant_id, client, created_at DESC);
  `);
};

export const down = (pgm) => {
  pgm.sql(`
    DROP INDEX IF EXISTS api_calls_client_idx;
    ALTER TABLE api_calls DROP COLUMN IF EXISTS client;
  `);
};
