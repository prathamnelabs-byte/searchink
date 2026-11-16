/**
 * Conversations: the memory the assistant was missing.
 *
 * /ask accepted only a question, so a follow-up had no idea what the previous
 * exchange had established. "And what about the penalty clause?" could not know
 * that "the penalty clause" lived in the document the last answer cited.
 *
 * A conversation keeps both sides of every turn — the answer is what the next
 * question refers to — plus the evidence, so citation [1] keeps its meaning
 * across turns. Only the last N turns are carried into the prompt: a 3B model
 * answering in seconds cannot afford a 30-turn history.
 */
import { randomBytes } from 'node:crypto';
import { query, queryAs } from '../db.js';

/** How much history reaches the model. Tuned for a small local model. */
export const HISTORY_TURNS = 4;

export interface Turn {
  role: 'user' | 'assistant';
  content: string;
  /** The passages an answer was built from, so a reopened chat still shows its sources. */
  evidence?: unknown;
}

export interface ConversationRow {
  id: string;
  title: string | null;
}

function titleFrom(question: string): string {
  const clean = question.trim().replace(/\s+/g, ' ');
  return clean.length > 70 ? clean.slice(0, 67) + '…' : clean;
}

/** Start a conversation, or return the caller's most recent one if it is fresh. */
/** Always a NEW conversation. A question without an explicit thread id is not a follow-up. */
export async function startConversation(
  tenantId: string, userId: string, question: string,
): Promise<ConversationRow> {
  const made = await queryAs<{ id: string; title: string | null }>(
    tenantId,
    `INSERT INTO conversations (tenant_id, user_id, title) VALUES ($1, $2, $3) RETURNING id, title`,
    [tenantId, userId, titleFrom(question)],
  );
  return made.rows[0] as ConversationRow;
}

/** Fetch a thread only if it belongs to this user; null otherwise. */
export async function conversationOwnedBy(
  tenantId: string, userId: string, conversationId: string,
): Promise<ConversationRow | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationId)) {
    return null;
  }
  const r = await queryAs<{ id: string; title: string | null }>(
    tenantId,
    `SELECT id, title FROM conversations WHERE tenant_id = $1 AND user_id = $2 AND id = $3`,
    [tenantId, userId, conversationId],
  ).catch(() => ({ rows: [] as { id: string; title: string | null }[] }));
  return (r.rows[0] as ConversationRow) ?? null;
}

export async function ensureConversation(tenantId: string, userId: string, question: string): Promise<ConversationRow> {
  const fresh = await queryAs<{ id: string; title: string | null }>(
    tenantId,
    `SELECT id, title FROM conversations
      WHERE tenant_id = $1 AND user_id = $2 AND updated_at > now() - interval '2 hours'
      ORDER BY updated_at DESC LIMIT 1`,
    [tenantId, userId],
  );
  if (fresh.rows.length) return fresh.rows[0] as ConversationRow;

  const made = await queryAs<{ id: string; title: string | null }>(
    tenantId,
    `INSERT INTO conversations (tenant_id, user_id, title) VALUES ($1, $2, $3) RETURNING id, title`,
    [tenantId, userId, titleFrom(question)],
  );
  return made.rows[0] as ConversationRow;
}

/** The last N turns, oldest first — what the model sees as context. */
/**
 * A conversation that is never written down.
 *
 * An API caller asks a question, gets an answer and leaves; it is not having a
 * conversation with us. Persisting those turns put an agent's questions into the
 * stored record, where they showed up as the workspace's own history and
 * inflated /context for whoever was named in the question. Browser sessions keep
 * their history; key holders get an answer and nothing remembered.
 */
export const STATELESS_CONVERSATION = { id: null } as unknown as ConversationRow;

function isStateless(conversationId: string | null): boolean {
  return !conversationId;
}

export async function recentTurns(tenantId: string, conversationId: string, limit = HISTORY_TURNS): Promise<Turn[]> {
  if (isStateless(conversationId)) return [];
  const rows = await queryAs<{ role: string; content: string }>(
    tenantId,
    `SELECT role, content FROM conversation_turns
      WHERE conversation_id = $1
      ORDER BY id DESC LIMIT $2`,
    // $1 is the CONVERSATION. It used to be the tenant id, so this always came
    // back empty and every follow-up lost the exchange before it — the memory the
    // whole feature promises was never actually loaded.
    [conversationId, limit * 2],     // each turn is two rows (question + answer)
  );
  return rows.rows.reverse().map((r) => ({ role: r.role as Turn['role'], content: r.content }));
}

export async function appendTurn(
  tenantId: string,
  conversationId: string,
  turn: Turn,
  evidence?: unknown,
): Promise<void> {
  if (isStateless(conversationId)) return;
  await queryAs(
    tenantId,
    `INSERT INTO conversation_turns (conversation_id, role, content, evidence) VALUES ($1, $2, $3, $4)`,
    [conversationId, turn.role, turn.content, evidence ? JSON.stringify(evidence) : null],
  );
  await queryAs(tenantId, `UPDATE conversations SET updated_at = now() WHERE id = $1`, [conversationId]);
}

/** The whole thread, for the UI to render as a chat. */
export async function conversationTurns(tenantId: string, conversationId: string, limit = 40): Promise<Turn[]> {
  const rows = await queryAs<{ role: string; content: string; evidence: unknown }>(
    tenantId,
    `SELECT role, content, evidence FROM conversation_turns WHERE conversation_id = $1 ORDER BY id ASC LIMIT $2`,
    // the conversation id, not the tenant — see recentTurns
    [conversationId, limit],
  );
  return rows.rows.map((r) => ({
    role: r.role as Turn['role'],
    content: r.content,
    ...(r.evidence ? { evidence: r.evidence } : {}),
  }));
}

/** The caller's own threads, newest first — what the assistant's history lists. */
export interface ConversationSummary {
  id: string;
  title: string | null;
  updated_at: string;
  turns: number;
  pinned: boolean;
  shared: boolean;
}

export async function listConversations(
  tenantId: string,
  userId: string,
  limit = 40,
): Promise<ConversationSummary[]> {
  const rows = await queryAs<ConversationSummary>(
    tenantId,
    `SELECT c.id::text AS id,
            c.title,
            to_char(c.updated_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS updated_at,
            c.pinned,
            (c.share_token IS NOT NULL) AS shared,
            (SELECT count(*)::int FROM conversation_turns t WHERE t.conversation_id = c.id) AS turns
       FROM conversations c
      WHERE c.tenant_id = $1 AND c.user_id = $2 AND c.deleted_at IS NULL
      ORDER BY c.pinned DESC, c.updated_at DESC
      LIMIT $3`,
    [tenantId, userId, limit],
  );
  return rows.rows;
}

/** Rename a chat. An empty name clears it back to the generated title. */
export async function renameConversation(
  tenantId: string,
  userId: string,
  conversationId: string,
  title: string,
): Promise<boolean> {
  const clean = title.trim().slice(0, 120);
  const r = await queryAs(
    tenantId,
    `UPDATE conversations SET title = $4, updated_at = updated_at
      WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND deleted_at IS NULL`,
    [tenantId, userId, conversationId, clean || null],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function setConversationPinned(
  tenantId: string,
  userId: string,
  conversationId: string,
  pinned: boolean,
): Promise<boolean> {
  const r = await queryAs(
    tenantId,
    `UPDATE conversations SET pinned = $4
      WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND deleted_at IS NULL`,
    [tenantId, userId, conversationId, pinned],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Soft delete: the chat disappears from every listing but the record survives. */
export async function deleteConversation(
  tenantId: string,
  userId: string,
  conversationId: string,
): Promise<boolean> {
  const r = await queryAs(
    tenantId,
    `UPDATE conversations SET deleted_at = now(), share_token = NULL
      WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND deleted_at IS NULL`,
    [tenantId, userId, conversationId],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Create (or reuse) a read-only share token for one chat. */
export async function shareConversation(
  tenantId: string,
  userId: string,
  conversationId: string,
): Promise<string | null> {
  const token = randomBytes(18).toString('base64url');
  const r = await queryAs<{ share_token: string }>(
    tenantId,
    `UPDATE conversations SET share_token = COALESCE(share_token, $4)
      WHERE tenant_id = $1 AND user_id = $2 AND id = $3 AND deleted_at IS NULL
      RETURNING share_token`,
    [tenantId, userId, conversationId, token],
  );
  return r.rows[0]?.share_token ?? null;
}

export async function unshareConversation(
  tenantId: string,
  userId: string,
  conversationId: string,
): Promise<boolean> {
  const r = await queryAs(
    tenantId,
    `UPDATE conversations SET share_token = NULL
      WHERE tenant_id = $1 AND user_id = $2 AND id = $3`,
    [tenantId, userId, conversationId],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * A shared chat, read by token. No session: the token IS the permission, which is
 * why it is random and revocable. Only the title and the turns are exposed.
 */
export async function sharedConversation(
  token: string,
): Promise<{ title: string | null; created_at: string; turns: Turn[] } | null> {
  if (!token || token.length < 16) return null;
  const found = await query<{ id: string; tenant_id: string; title: string | null; created_at: string }>(
    // The tenant is not known until the token is looked up, so the lookup itself
    // runs without a tenant scope — it is the one query that must.
    `SELECT id::text AS id, tenant_id::text AS tenant_id, title,
            to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS created_at
       FROM conversations
      WHERE share_token = $1 AND deleted_at IS NULL
      LIMIT 1`,
    [token],
  ).catch(() => ({ rows: [] as { id: string; tenant_id: string; title: string | null; created_at: string }[] }));
  const row = found.rows[0];
  if (!row) return null;
  const turns = await queryAs<Turn>(
    row.tenant_id,
    `SELECT role, content, evidence
       FROM conversation_turns
      WHERE conversation_id = $1
      ORDER BY id ASC
      LIMIT 200`,
    [row.id],
  );
  return { title: row.title, created_at: row.created_at, turns: turns.rows };
}

/** Start fresh: the next question opens a new conversation. */
export async function closeConversations(tenantId: string, userId: string): Promise<number> {
  const r = await queryAs(
    tenantId,
    `UPDATE conversations SET updated_at = now() - interval '3 hours'
      WHERE tenant_id = $1 AND user_id = $2 AND updated_at > now() - interval '2 hours'`,
    [tenantId, userId],
  );
  return r.rowCount ?? 0;
}
