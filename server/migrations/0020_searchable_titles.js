/**
 * Searchable titles.
 *
 * The lexical arm matched only `chunks.tsv`, so `documents.title` was never
 * searchable: renaming a file changed what the UI displayed but not what a
 * search could find. That made renaming a cosmetic act, and it made "save the
 * file under a name you will remember" advice that the engine could not honour.
 *
 * `title_tsv` is a generated column, so Postgres recomputes it on every UPDATE
 * of `title` — there is no second place to remember to write on rename, and no
 * way for the two to drift.
 */
export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE documents
      ADD COLUMN IF NOT EXISTS title_tsv tsvector
      GENERATED ALWAYS AS (to_tsvector('english', coalesce(title, ''))) STORED
  `);
  pgm.sql(`CREATE INDEX IF NOT EXISTS documents_title_tsv_gin ON documents USING gin (title_tsv)`);
}

export async function down(pgm) {
  pgm.sql(`DROP INDEX IF EXISTS documents_title_tsv_gin`);
  pgm.sql(`ALTER TABLE documents DROP COLUMN IF EXISTS title_tsv`);
}
