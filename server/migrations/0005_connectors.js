/**
 * Migration 0005 - connector accounts and sync runs (Phase 4).
 *
 * FLAGGED: neither table appears in Appendix A, which defines the six core
 * tables plus acl_entries. But the plan REQUIRES both:
 *
 *   task 4.1 - "encrypted token storage" needs somewhere to store tokens;
 *              Appendix A gives no such column or table.
 *   task 4.4 - "`sync_runs`, SSE progress" names the table explicitly.
 *
 * So these are the plan's own requirements with DDL supplied to match, exactly
 * like audit_log in Phase 2. If Appendix A was meant to be exhaustive, these
 * are the two additions Phase 4 needs.
 *
 * TOKENS ARE STORED ENCRYPTED, NOT PLAINTEXT: AES-256-GCM with a key derived
 * from SESSION_SECRET (see services/tokenCrypto.ts). A database dump must not
 * hand someone the ability to read a customer's Drive. The verification key is
 * derived rather than a new env var so that rotating SESSION_SECRET also
 * invalidates every stored token - a deliberate coupling: the blast radius of
 * losing the session secret is "everyone signs in again", not "every
 * integration is silently compromised".
 */

export const shorthands = undefined;

export async function up(pgm) {
  pgm.sql(`
    CREATE TABLE connector_accounts (
      id BIGSERIAL PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      connector TEXT NOT NULL,                 -- 'gdrive', 'filesystem', ...
      external_account_id TEXT NOT NULL,       -- the provider's subject
      email TEXT,
      access_token_encrypted TEXT NOT NULL,
      refresh_token_encrypted TEXT NOT NULL,
      token_expires_at TIMESTAMPTZ NOT NULL,
      scopes TEXT[] NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'active',   -- active | revoked | error
      -- The provider's delta cursor (task 4.2). Opaque to everything but the
      -- adapter that issued it.
      cursor TEXT,
      last_synced_at TIMESTAMPTZ,
      error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, connector, external_account_id)
    );
  `);
  pgm.sql(
    'CREATE INDEX connector_accounts_tenant_idx ON connector_accounts (tenant_id, connector);',
  );

  pgm.sql(`
    CREATE TABLE sync_runs (
      id BIGSERIAL PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      connector TEXT NOT NULL,
      account_id BIGINT REFERENCES connector_accounts(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'running',   -- running | succeeded | failed
      cursor_before TEXT,
      cursor_after TEXT,
      added INT NOT NULL DEFAULT 0,
      updated INT NOT NULL DEFAULT 0,
      deleted INT NOT NULL DEFAULT 0,
      error TEXT,
      started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      finished_at TIMESTAMPTZ
    );
  `);
  // Task 4.4 reads "the most recent run per connector" and the SSE stream
  // tails this table, so both want (connector, started_at) together.
  pgm.sql(
    'CREATE INDEX sync_runs_connector_started_idx ON sync_runs (tenant_id, connector, started_at DESC);',
  );
}

export async function down(pgm) {
  pgm.sql('DROP TABLE IF EXISTS sync_runs;');
  pgm.sql('DROP TABLE IF EXISTS connector_accounts;');
}
