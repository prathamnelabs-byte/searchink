/**
 * Migration 0010 - departments.
 *
 * `documents.department_id` has existed since the first schema and was never
 * wired: the picker derived departments from `split_part(path,'/',1)`, so 195 of
 * 486 documents (everything sitting at the root of a connected folder) belonged
 * to no department at all. A document now belongs to one, and who decided is
 * recorded — because the classification has to be correctable by hand and a
 * correction must never be overwritten by a later inference.
 *
 * `source` on the document records who decided:
 *   folder    — the directory it lives in was named after a department
 *   inferred  — read from the document's own title/text
 *   manual    — a person chose it (only a person may change this one)
 */
export const shorthands = undefined;

export async function up(pgm) {
  pgm.sql(`
    CREATE TABLE departments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      slug TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'system',     -- where the name came from: folder | inferred | manual | system
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (tenant_id, slug)
    );

    CREATE INDEX idx_departments_tenant ON departments(tenant_id, slug);

    ALTER TABLE documents
      ADD COLUMN department_set_by TEXT,          -- folder | inferred | manual
      ADD CONSTRAINT documents_department_fk
        FOREIGN KEY (department_id) REFERENCES departments(id) ON DELETE SET NULL;

    CREATE INDEX idx_documents_department
      ON documents(tenant_id, department_id)
      WHERE department_id IS NOT NULL;
  `);
}

export async function down(pgm) {
  pgm.sql(`
    DROP INDEX IF EXISTS idx_documents_department;
    ALTER TABLE documents DROP CONSTRAINT IF EXISTS documents_department_fk;
    ALTER TABLE documents DROP COLUMN IF EXISTS department_set_by;
    DROP TABLE IF EXISTS departments;
  `);
}
