/**
 * Migration 0002 - the vector index (plan task 1.2).
 *
 * Done when: "a nearest-neighbour query returns sensible neighbours for a
 * known chunk."
 *
 * The embedding COLUMN was created in migration 0001 because Appendix A defines
 * it as part of the chunks table. The INDEX is this task's job - building an
 * HNSW index before any embeddings exist is wasted work, and the plan's own
 * phase order puts "the index" here.
 *
 * HNSW with cosine distance: the embeddings are normalised (unit length), so
 * cosine and inner product rank identically, but cosine is the operator that
 * matches how the model was trained.
 */

export const shorthands = undefined;

export async function up(pgm) {
  // vector_cosine_ops: cosine distance (<=>). m and ef_construction are the
  // pgvector defaults, which are appropriate at this corpus size.
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS chunks_embedding_hnsw_idx
      ON chunks USING hnsw (embedding vector_cosine_ops);
  `);

  // Partial index for the common query shape: only indexed chunks with an
  // embedding are ever searched.
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS chunks_has_embedding_idx
      ON chunks (tenant_id)
      WHERE embedding IS NOT NULL;
  `);
}

export async function down(pgm) {
  pgm.sql('DROP INDEX IF EXISTS chunks_has_embedding_idx;');
  pgm.sql('DROP INDEX IF EXISTS chunks_embedding_hnsw_idx;');
}
