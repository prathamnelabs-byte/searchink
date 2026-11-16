/**
 * Migration 0003 - the access control list (plan task 2.1) and the audit log
 * (task 2.6).
 *
 * acl_entries is taken verbatim from Appendix A.
 *
 * NOTE ON audit_log: task 2.6 requires it ("audit_log writes - on search and on
 * document open - verify: a row appears per search with your user id and a
 * query hash"), but Appendix A does not include it - that appendix lists the
 * six core tables plus acl_entries. The plan therefore names a table it never
 * defines, so the DDL below is supplied to match the task's stated requirements
 * and nothing more. FLAGGED: if Appendix A was meant to be exhaustive, this
 * table is the one addition Phase 2 needs.
 *
 * Permissions are ROWS, not a column on the document. A single visibility enum
 * cannot express "visible to the Finance group and to three named reviewers",
 * which is what real source permissions look like.
 */

export const shorthands = undefined;

export async function up(pgm) {
  pgm.sql(`
    CREATE TABLE acl_entries (
      id BIGSERIAL PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      principal TEXT NOT NULL,        -- user:<uuid> | group:<uuid> | tenant:<uuid>
      permission TEXT NOT NULL,       -- read | write | admin
      source TEXT NOT NULL,           -- which connector asserted this
      asserted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, document_id, principal, permission)
    );
  `);

  // The query-time predicate (task 2.5) filters on exactly this tuple.
  pgm.sql(
    'CREATE INDEX acl_entries_lookup_idx ON acl_entries (tenant_id, principal, document_id);',
  );
  pgm.sql('CREATE INDEX acl_entries_document_idx ON acl_entries (document_id);');

  // Constrain the shape so a malformed principal cannot be written silently.
  pgm.sql(`
    ALTER TABLE acl_entries
      ADD CONSTRAINT acl_entries_principal_shape
      CHECK (principal ~ '^(user|group|tenant):[0-9a-fA-F-]{36}$|^tenant:all$');
  `);
  pgm.sql(`
    ALTER TABLE acl_entries
      ADD CONSTRAINT acl_entries_permission_enum
      CHECK (permission IN ('read', 'write', 'admin'));
  `);

  // ---- audit log (task 2.6)
  pgm.sql(`
    CREATE TABLE audit_log (
      id BIGSERIAL PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      user_id UUID REFERENCES users(id) ON DELETE SET NULL,
      action TEXT NOT NULL,           -- 'search' | 'document_open'
      document_id UUID REFERENCES documents(id) ON DELETE SET NULL,
      query_hash TEXT,                -- sha256 of the query; never the raw text
      result_count INT,
      refused BOOLEAN,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  pgm.sql('CREATE INDEX audit_log_tenant_created_idx ON audit_log (tenant_id, created_at DESC);');
  pgm.sql('CREATE INDEX audit_log_user_created_idx ON audit_log (user_id, created_at DESC);');
}

export async function down(pgm) {
  pgm.sql('DROP TABLE IF EXISTS audit_log;');
  pgm.sql('DROP TABLE IF EXISTS acl_entries;');
}
