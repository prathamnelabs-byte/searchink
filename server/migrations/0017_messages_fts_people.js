/**
 * A chat question is usually a person's NAME ("what did Vishwas say?"), and the
 * name lives in sender_name — not in the body. The original messages_fts index
 * covered subject+body only, so those questions returned zero messages while the
 * media arm filled the result list with photos.
 *
 * The index must match the expression the arm actually queries, otherwise the
 * planner falls back to a sequential scan over every message: adding the sender
 * to an UNINDEXED expression cost 4.6s per search on a 39k-message mailbox.
 */
export async function up(pgm) {
  pgm.sql(`
    CREATE INDEX IF NOT EXISTS messages_fts_people ON messages USING gin (
      to_tsvector('english',
        coalesce(subject, '') || ' ' || coalesce(body_text, '') || ' ' ||
        coalesce(sender_name, '') || ' ' || coalesce(sender_address, ''))
    );
  `);
}

export async function down(pgm) {
  pgm.sql('DROP INDEX IF EXISTS messages_fts_people;');
}
