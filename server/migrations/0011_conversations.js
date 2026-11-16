/**
 * Migration 0011 - conversations.
 *
 * /ask was stateless: every question was answered in isolation, so a follow-up
 * like "and what about the penalty clause?" had no idea the previous question
 * had established which document it meant. The conversation is the missing
 * context, and it is kept per user so two people never see each other's thread.
 *
 * A turn is stored BOTH sides (question and answer) because the answer is what
 * the next question refers to. The assistant's evidence is stored too: when a
 * later turn cites [1], it means the same source as it did before.
 */
export const shorthands = undefined;

export async function up(pgm) {
  pgm.sql(`
    CREATE TABLE conversations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT,                              -- first question, shortened
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX idx_conversations_user ON conversations(tenant_id, user_id, updated_at DESC);

    CREATE TABLE conversation_turns (
      id BIGSERIAL PRIMARY KEY,
      conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      role TEXT NOT NULL,                      -- 'user' | 'assistant'
      content TEXT NOT NULL,
      -- what the assistant found, so [1] keeps its meaning across turns
      evidence JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE INDEX idx_turns_conversation ON conversation_turns(conversation_id, id);
  `);
}

export async function down(pgm) {
  pgm.sql(`
    DROP INDEX IF EXISTS idx_turns_conversation;
    DROP TABLE IF EXISTS conversation_turns;
    DROP INDEX IF EXISTS idx_conversations_user;
    DROP TABLE IF EXISTS conversations;
  `);
}
