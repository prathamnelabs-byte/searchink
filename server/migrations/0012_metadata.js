/**
 * Migration 0012 - metadata + failure classification.
 *
 * Two problems this solves:
 *
 * 1. FAILURES WERE UNEXPLAINED. Nearly 800 documents sat in `failed` with no
 *    reason recorded, so nobody could tell a `.lnk` shortcut (never a
 *    document) apart from a PDF that timed out. `last_error` records why and
 *    `failure_kind` splits them into 'unsupported' (skip forever) vs 'error'
 *    (worth retrying when the file changes).
 *
 * 2. METADATA WAS THIN. Search results and the details panel only knew title,
 *    path and date. These columns add author, language, size, page/word count,
 *    the document's own date, and a coarse type (invoice / report / email /
 *    code / photo ...) used for badges and type-aware ranking.
 */
export const shorthands = undefined;

export async function up(pgm) {
  await pgm.sql(`
    ALTER TABLE documents
      ADD COLUMN IF NOT EXISTS last_error TEXT,
      ADD COLUMN IF NOT EXISTS failure_kind TEXT,
      ADD COLUMN IF NOT EXISTS author TEXT,
      ADD COLUMN IF NOT EXISTS language TEXT,
      ADD COLUMN IF NOT EXISTS word_count INTEGER,
      ADD COLUMN IF NOT EXISTS page_count INTEGER,
      ADD COLUMN IF NOT EXISTS byte_size BIGINT,
      ADD COLUMN IF NOT EXISTS source_date TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS doc_kind TEXT;
  `);

  await pgm.sql(
    'CREATE INDEX IF NOT EXISTS idx_documents_doc_kind ON documents(doc_kind) WHERE doc_kind IS NOT NULL;',
  );
  await pgm.sql(
    'CREATE INDEX IF NOT EXISTS idx_documents_failure_kind ON documents(failure_kind) WHERE failure_kind IS NOT NULL;',
  );
}

export async function down(pgm) {
  await pgm.sql(`
    ALTER TABLE documents
      DROP COLUMN IF EXISTS last_error,
      DROP COLUMN IF EXISTS failure_kind,
      DROP COLUMN IF EXISTS author,
      DROP COLUMN IF EXISTS language,
      DROP COLUMN IF NOT EXISTS word_count,
      DROP COLUMN IF EXISTS page_count,
      DROP COLUMN IF EXISTS byte_size,
      DROP COLUMN IF EXISTS source_date,
      DROP COLUMN IF EXISTS doc_kind;
  `);
}
