/**
 * Chat management: pin, rename, delete and share.
 *
 * Deletion is soft. A chat is the user's own record of a question they asked, and
 * a hard DELETE would take the evidence with it through the CASCADE on
 * conversation_turns — a mis-click could not be undone. `deleted_at` hides it from
 * every listing instead.
 *
 * `share_token` is a bearer credential: anyone holding it can read that one chat.
 * It is random (not derived from the id), nullable, and revocable by setting it
 * back to NULL.
 */
export async function up(pgm) {
  pgm.sql(`
    ALTER TABLE conversations ADD COLUMN IF NOT EXISTS pinned boolean NOT NULL DEFAULT false;
    ALTER TABLE conversations ADD COLUMN IF NOT EXISTS share_token text;
    ALTER TABLE conversations ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

    CREATE UNIQUE INDEX IF NOT EXISTS conversations_share_token_idx
      ON conversations (share_token) WHERE share_token IS NOT NULL;

    CREATE INDEX IF NOT EXISTS conversations_pinned_idx
      ON conversations (tenant_id, user_id, pinned DESC, updated_at DESC)
      WHERE deleted_at IS NULL;
  `);
}

export async function down(pgm) {
  pgm.sql(`
    DROP INDEX IF EXISTS conversations_pinned_idx;
    DROP INDEX IF EXISTS conversations_share_token_idx;
    ALTER TABLE conversations DROP COLUMN IF EXISTS deleted_at;
    ALTER TABLE conversations DROP COLUMN IF EXISTS share_token;
    ALTER TABLE conversations DROP COLUMN IF EXISTS pinned;
  `);
}
