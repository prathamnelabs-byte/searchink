/**
 * Migration 0006 - connected file sources (local folders, Google Drive).
 *
 * The plan's Phase 4 covers connectors but only accounts/tokens (0005). A user
 * connecting THEIR OWN folder or Drive needs a row that says: which root, whose
 * it is, is it healthy, how many files came from it. That is this table.
 *
 * Google Drive keeps its tokens in connector_accounts (0005); this table holds
 * the user-visible source entry for both kinds, so /sources is one list.
 */

export const shorthands = undefined;

export async function up(pgm) {
  pgm.sql(`
    CREATE TABLE file_sources (
      id BIGSERIAL PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      owner_id UUID REFERENCES users(id) ON DELETE SET NULL,
      kind TEXT NOT NULL,                      -- 'local' | 'google-drive'
      label TEXT NOT NULL,
      root_path TEXT,                          -- local folders only
      connector TEXT NOT NULL,                 -- documents.connector written for this source
      status TEXT NOT NULL DEFAULT 'active',   -- active | scanning | error | disconnected
      file_count INTEGER NOT NULL DEFAULT 0,
      last_scan_at TIMESTAMPTZ,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, connector)
    );
  `);

  pgm.sql('CREATE INDEX file_sources_tenant_idx ON file_sources (tenant_id, kind);');

  // A local source is one folder per connector name, so a second connect of the
  // same path updates rather than duplicates. Nulls are allowed for Drive.
  pgm.sql('CREATE UNIQUE INDEX file_sources_local_path_idx ON file_sources (tenant_id, root_path) WHERE root_path IS NOT NULL;');
}

export async function down(pgm) {
  pgm.sql('DROP TABLE IF EXISTS file_sources;');
}
