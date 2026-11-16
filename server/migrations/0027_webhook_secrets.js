/**
 * Webhook signing secrets.
 *
 * A callback URL is not a secret: it travels through config files and dashboards.
 * Without a signature, anyone who learns it can post a convincing fake "answer"
 * to the receiver. Each key therefore gets a shared secret it can use to verify
 * that a delivery really came from this engine.
 */
export const up = (pgm) => {
  pgm.sql(`
    ALTER TABLE api_keys
      ADD COLUMN IF NOT EXISTS webhook_secret text;
  `);
};

export const down = (pgm) => {
  pgm.sql(`ALTER TABLE api_keys DROP COLUMN IF EXISTS webhook_secret;`);
};
