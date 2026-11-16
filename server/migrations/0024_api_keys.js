/**
 * API keys for external agents.
 *
 * Until now every endpoint required a browser session cookie, so a CRM bot, a
 * quotation tool or any other AI agent had no way in. These keys are the missing
 * door: a caller presents `Authorization: Bearer sk_live_...` and is resolved to
 * the same tenant and principal set a signed-in user would get.
 *
 * Only a SHA-256 hash of the key is stored. The plaintext is shown once, at
 * creation, and cannot be recovered — the same rule a password follows.
 */
export const up = (pgm) => {
  pgm.sql(`
    CREATE TABLE IF NOT EXISTS api_keys (
      id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id    UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      name         TEXT NOT NULL,
      prefix       TEXT NOT NULL,
      key_hash     TEXT NOT NULL UNIQUE,
      created_by   UUID REFERENCES users(id) ON DELETE SET NULL,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_used_at TIMESTAMPTZ,
      revoked_at   TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS api_keys_tenant_idx ON api_keys (tenant_id, created_at DESC);
  `);
};

export const down = (pgm) => {
  pgm.sql('DROP TABLE IF EXISTS api_keys;');
};
