/**
 * Migration 0014 - correct refresh_runs.source_id.
 *
 * 0013 typed it uuid. `file_sources.id` is bigint (a serial), so every write
 * failed with `invalid input syntax for type uuid: "6"`. The table is empty at
 * this point, so the column is replaced rather than converted - there is no
 * data to preserve and a straight type change cannot be done from uuid to
 * bigint without a USING clause that would have nothing to convert anyway.
 */
export const shorthands = undefined;

export async function up(pgm) {
  await pgm.sql('DROP TABLE IF EXISTS refresh_runs');
  await pgm.sql(`
    CREATE TABLE refresh_runs (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id   uuid NOT NULL,
      source_id   bigint NOT NULL,
      started_at  timestamptz NOT NULL DEFAULT now(),
      finished_at timestamptz,
      indexed     integer NOT NULL DEFAULT 0,
      skipped     integer NOT NULL DEFAULT 0,
      failed      integer NOT NULL DEFAULT 0,
      status      text NOT NULL DEFAULT 'running',
      detail      text
    );
  `);
  await pgm.sql(
    'CREATE INDEX IF NOT EXISTS idx_refresh_runs_source ON refresh_runs(source_id, started_at DESC);',
  );
}

export async function down(pgm) {
  await pgm.sql('DROP TABLE IF EXISTS refresh_runs');
}
