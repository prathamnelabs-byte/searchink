/**
 * Migration 0007 - dashboard layer: pins + the user's own search history.
 *
 * Why search_history exists at all, when audit_log already records every search:
 * the audit deliberately stores a QUERY HASH, never the text, so that the trail
 * cannot become a copy of everything the organisation searched for. That is the
 * right call for an audit log - and it is exactly why it cannot render a
 * "Recent searches" list. So the user's own recent queries are kept separately,
 * scoped to that user, readable only by them, and clearable by them. Two tables,
 * two different jobs, neither pretending to be the other.
 *
 * pins: the dashboard's PINNED FOLDERS / PINNED FILES. A folder pin is a path
 * prefix into documents.path; a file pin is a document id. Both are per user.
 */

export const shorthands = undefined;

export async function up(pgm) {
  pgm.sql(`
    CREATE TABLE search_history (
      id BIGSERIAL PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      q TEXT NOT NULL,
      result_count INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  pgm.sql('CREATE INDEX search_history_user_idx ON search_history (tenant_id, user_id, created_at DESC);');

  pgm.sql(`
    CREATE TABLE pins (
      id BIGSERIAL PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      user_id UUID REFERENCES users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,                    -- 'folder' | 'file'
      label TEXT NOT NULL,
      folder_prefix TEXT,                    -- kind='folder': prefix into documents.path
      document_id UUID REFERENCES documents(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  pgm.sql('CREATE INDEX pins_user_idx ON pins (tenant_id, user_id, kind);');
  pgm.sql("CREATE UNIQUE INDEX pins_unique_idx ON pins (tenant_id, user_id, kind, label);");
}

export async function down(pgm) {
  pgm.sql('DROP TABLE IF EXISTS pins;');
  pgm.sql('DROP TABLE IF EXISTS search_history;');
}
