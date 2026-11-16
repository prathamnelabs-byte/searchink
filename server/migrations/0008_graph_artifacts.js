/**
 * Migration 0008 - Graphify knowledge-graph artifacts.
 *
 * One row per extraction root: where the artifact lives, what scope it covers
 * (code vs documents), how big the resulting graph is, and - importantly - why
 * a build did not happen. A 'blocked' row is not a failure: document-scope
 * extraction needs an LLM backend (Graphify's semantic stage), so the row
 * records the exact reason instead of pretending the corpus is indexed.
 */
export const shorthands = undefined;

export async function up(pgm) {
  pgm.sql(`
    CREATE TABLE graph_artifacts (
      id BIGSERIAL PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      root_path TEXT NOT NULL,
      artifact_dir TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'code',          -- 'code' | 'documents'
      status TEXT NOT NULL DEFAULT 'pending',      -- pending | building | built | blocked | failed
      backend TEXT,                                 -- llm backend used, or 'none (local AST)'
      nodes INTEGER NOT NULL DEFAULT 0,
      edges INTEGER NOT NULL DEFAULT 0,
      communities INTEGER NOT NULL DEFAULT 0,
      detail TEXT,                                  -- machine-readable outcome / error
      built_at TIMESTAMPTZ,
      built_seconds REAL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  pgm.sql('CREATE UNIQUE INDEX graph_artifacts_root_idx ON graph_artifacts (tenant_id, root_path);');
  pgm.sql('CREATE INDEX graph_artifacts_status_idx ON graph_artifacts (tenant_id, status);');
}

export async function down(pgm) {
  pgm.sql('DROP TABLE IF EXISTS graph_artifacts;');
}
