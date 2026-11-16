/**
 * Devices per account.
 *
 * A session cookie identifies a session, not a machine — sign in from a second
 * laptop and the first session is still silently valid. This table makes the
 * machine explicit: one row per browser profile, counted against a per-account
 * limit, listed in Access & Roles, and revocable.
 */
export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS devices (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id    uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_key   text NOT NULL,
      label        text NOT NULL DEFAULT 'Unknown device',
      user_agent   text,
      ip           text,
      created_at   timestamptz NOT NULL DEFAULT now(),
      last_seen_at timestamptz NOT NULL DEFAULT now(),
      revoked_at   timestamptz,
      UNIQUE (user_id, device_key)
    );

    CREATE INDEX IF NOT EXISTS devices_user_idx
      ON devices (user_id, last_seen_at DESC);
  `);
};

export const down = (pgm) => {
  pgm.sql('DROP TABLE IF EXISTS devices;');
};
