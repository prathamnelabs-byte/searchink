/**
 * Migration 0001 - Phase 0 schema (plan task 0.5).
 *
 * Source of truth: Appendix A of Nelabs-Search-Implementation-Plan-v3.
 * Six tables: tenants, users, groups, group_members, documents, chunks.
 *
 * Deliberate boundaries, per the phase plan:
 *   - acl_entries is NOT created here. It is Phase 2, task 2.1.
 *   - The HNSW vector index is NOT created here. Task 1.2 owns "the index",
 *     and building an HNSW index before any embeddings exist is wasted work.
 *     The embedding COLUMN is created now because Appendix A defines it as part
 *     of the chunks table.
 */

export const shorthands = undefined;

export async function up(pgm) {
  // Task 0.3: the extension must exist before the vector column can be declared.
  pgm.sql('CREATE EXTENSION IF NOT EXISTS vector;');

  pgm.sql(`
    CREATE TABLE tenants (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  pgm.sql(`
    CREATE TABLE users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      display_name TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, email)
    );
  `);

  pgm.sql(`
    CREATE TABLE groups (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, name)
    );
  `);

  pgm.sql(`
    CREATE TABLE group_members (
      group_id UUID NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (group_id, user_id)
    );
  `);

  pgm.sql(`
    CREATE TABLE documents (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      connector TEXT NOT NULL,
      external_id TEXT NOT NULL,
      revision TEXT,
      title TEXT NOT NULL,
      mime_type TEXT,
      path TEXT,
      owner_id UUID REFERENCES users(id) ON DELETE SET NULL,
      department_id UUID,
      object_key TEXT,
      content_hash TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      source_updated_at TIMESTAMPTZ,
      indexed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, connector, external_id)
    );
  `);

  // The unique constraint above is what makes re-ingesting a file idempotent:
  // one source file can only ever produce one row.
  pgm.sql('CREATE INDEX documents_tenant_connector_status_idx ON documents (tenant_id, connector, status);');
  pgm.sql('CREATE INDEX documents_content_hash_idx ON documents (content_hash);');

  pgm.sql(`
    CREATE TABLE chunks (
      id BIGSERIAL PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      ordinal INT NOT NULL,
      kind TEXT,
      label TEXT,
      text TEXT NOT NULL,
      tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
      embedding vector(768),
      token_count INT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (document_id, ordinal)
    );
  `);

  pgm.sql('CREATE INDEX chunks_tenant_document_idx ON chunks (tenant_id, document_id);');
  // Lexical arm of the hybrid query (task 1.3). Cheap, so built now.
  pgm.sql('CREATE INDEX chunks_tsv_idx ON chunks USING gin (tsv);');
}

export async function down(pgm) {
  pgm.sql('DROP TABLE IF EXISTS chunks;');
  pgm.sql('DROP TABLE IF EXISTS documents;');
  pgm.sql('DROP TABLE IF EXISTS group_members;');
  pgm.sql('DROP TABLE IF EXISTS groups;');
  pgm.sql('DROP TABLE IF EXISTS users;');
  pgm.sql('DROP TABLE IF EXISTS tenants;');
  // The vector extension is left in place: other databases on this server may
  // depend on it, and dropping it is not this migration's business.
}
