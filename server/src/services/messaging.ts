/**
 * Conversation indexing.
 *
 * Messages from email and chat become indexed documents, so the assistant can
 * answer questions about an exchange itself - "what did we agree about the
 * delivery date" - rather than only about files that arrived through it.
 *
 * The important design decision: a message is stored TWICE, on purpose, with
 * different jobs.
 *
 *   documents  - the searchable artefact. Because a message becomes a normal
 *                document, it inherits lexical search, vector search, the
 *                permission filter, de-duplication, the context window and
 *                assistant grounding with no changes to any of those systems.
 *   messages   - the conversational record. Sender, direction, timestamps and
 *                the thread it belongs to, which the conversation view needs
 *                and a document row cannot express.
 *
 * messages.document_id is the join between them. The alternative - a separate
 * search path for conversations - would have meant reimplementing permission
 * filtering and ranking a second time, and two implementations of a security
 * boundary is one too many.
 *
 * The searchable text is deliberately composed rather than raw: header lines
 * are included so searching a person's name or a subject finds the message and
 * the snippet shown in results reads like something a person recognises.
 */
import { createHash } from 'node:crypto';
import { queryAs } from '../db.js';
import { ingestDocument } from './ingest.js';
import type { SourceDocument } from './adapters/types.js';

export interface Participant {
  name?: string;
  address?: string;
}

export interface IncomingMessage {
  /** The platform's own message id. Unique within the connector. */
  externalId: string;
  externalThreadId: string;
  threadTitle?: string;
  direction: 'in' | 'out';
  senderName?: string;
  senderAddress?: string;
  recipients?: Participant[];
  occurredAt: Date;
  subject?: string;
  bodyText: string;
  hasAttachments?: boolean;
  attachmentNames?: string[];
}

export interface RecordResult {
  messageId: string;
  documentId: string | null;
  status: 'indexed' | 'skipped' | 'failed';
}

/** Lowercased identity keys, so filtering by a person is case-insensitive. */
function keysFor(parts: Participant[]): string[] {
  const out = new Set<string>();
  for (const p of parts) {
    if (p.address) out.add(p.address.trim().toLowerCase());
    if (p.name) out.add(p.name.trim().toLowerCase());
  }
  return [...out];
}

/**
 * The text that actually gets indexed.
 *
 * Header lines first so a search for the sender or the subject matches, then the
 * body. Kept close to how the message reads, because the excerpt shown in search
 * results is taken from this text and should look like the conversation.
 */
function searchableText(m: IncomingMessage): string {
  const lines: string[] = [];
  if (m.subject) lines.push(`Subject: ${m.subject}`);
  if (m.senderName || m.senderAddress) {
    lines.push(`From: ${[m.senderName, m.senderAddress && `<${m.senderAddress}>`].filter(Boolean).join(' ')}`);
  }
  if (m.recipients?.length) {
    lines.push(`To: ${m.recipients.map((r) => r.name || r.address).filter(Boolean).join(', ')}`);
  }
  lines.push(`Date: ${m.occurredAt.toISOString()}`);
  lines.push(`Channel: ${m.direction === 'in' ? 'received' : 'sent'}`);
  if (m.attachmentNames?.length) lines.push(`Attachments: ${m.attachmentNames.join(', ')}`);
  lines.push('');
  lines.push(cleanMessageBody(m.bodyText));
  return lines.join('\n');
}

/**
 * Strip the artifacts that make a message unreadable to a language model.
 *
 * Marketing mail is full of link markers ("[1]", "[12]"), alt-text residue
 * ("None", "Image [11]") and runs of blank lines. The bracketed numbers are the
 * worst of it: passages are numbered [1]…[n] for citation, so a body containing
 * its own "[2]" makes the model echo a marker instead of writing a sentence —
 * observed as an answer that was literally "[2]".
 */
function cleanMessageBody(body: string): string {
  return body
    // HTML newsletters keep their <style> block and media queries after
    // html-to-text; they are not prose and they swamp a short passage.
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\}[^{}]*)*\}/g, ' ')
    .replace(/@media[^{]*\{[^}]*\}/g, ' ')
    .replace(/\{[^{}]*:[^{}]*\}/g, ' ')
    // Bare selector chains ("{ } .o_layout .o_mail_wrapper > [data-snippet]")
    // survive the braces going away, and HTML entities survive html-to-text.
    .replace(/&(?:amp;)+/g, '&')
    .replace(/&(?:nbsp|#160);/gi, ' ')
    .replace(/\[data-snippet\]/gi, ' ')
    .replace(/[.#][a-z][\w-]*(?:\s*[>+~]\s*[.#\[]?[\w-]+\]?)+/gi, ' ')
    .replace(/[{}]/g, ' ')
    // Bracketed numbers collide with our citation markers.
    .replace(/\s*\[\d{1,3}\]\s*/g, ' ')
    // Alt-text and link residue left by html-to-text.
    .replace(/\b(?:None|Image|logo|Icon|Button)\b\s*$/gim, ' ')
    .replace(/^\s*(?:None|Image|logo|Icon|Button)\s*$/gim, '')
    // Collapse the whitespace this leaves behind.
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function snippetOf(body: string, max = 160): string {
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Create or refresh a thread, returning its id. */
export async function ensureThread(
  tenantId: string,
  input: {
    connector: string;
    externalThreadId: string;
    /** null is meaningful: the thread has no subject yet. */
    title?: string | null;
    participants: Participant[];
    sourceId?: number | null;
  },
): Promise<string> {
  const keys = keysFor(input.participants);
  const r = await queryAs<{ id: string }>(
    tenantId,
    `INSERT INTO message_threads
       (tenant_id, connector, external_thread_id, title, participants, participant_keys, source_id)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6::text[],$7)
     ON CONFLICT (tenant_id, connector, external_thread_id) DO UPDATE
       SET title = COALESCE(EXCLUDED.title, message_threads.title),
           -- ACCUMULATE the people. A thread's participants grow as more of
           -- them write in; replacing with the newest message's list silently
           -- drops everyone who spoke earlier, so the "with whom" filter and
           -- the thread header would both forget them.
           participants = (
             SELECT COALESCE(jsonb_agg(DISTINCT p), '[]'::jsonb)
               FROM jsonb_array_elements(message_threads.participants || EXCLUDED.participants) p
           ),
           participant_keys = (
             SELECT COALESCE(array_agg(DISTINCT k), '{}'::text[])
               FROM unnest(message_threads.participant_keys || EXCLUDED.participant_keys) k
           ),
           source_id = COALESCE(EXCLUDED.source_id, message_threads.source_id),
           updated_at = now()
     RETURNING id`,
    [tenantId, input.connector, input.externalThreadId, input.title ?? null,
     JSON.stringify(input.participants), keys, input.sourceId ?? null],
  );
  return r.rows[0]!.id;
}

/**
 * Index one message.
 *
 * Idempotent: re-syncing the same message updates the existing row rather than
 * creating a second copy, which matters because incremental sync routinely
 * re-delivers messages it has already seen.
 */
export async function recordMessage(
  tenantId: string,
  connector: string,
  ownerId: string | null,
  m: IncomingMessage,
): Promise<RecordResult> {
  // Every participant field is coerced to a string at the boundary: a connector
  // that sends a number (a bare phone id, a numeric display name) would
  // otherwise throw inside `.trim()` and fail the whole sync with a 500.
  const s = (v: unknown): string | undefined => {
    if (v === null || v === undefined) return undefined;
    const t = String(v).trim();
    return t.length ? t : undefined;
  };

  const all: Participant[] = [
    { name: s(m.senderName), address: s(m.senderAddress) },
    ...(m.recipients ?? []).map((r) => ({ name: s(r?.name), address: s(r?.address) })),
  ].filter((p) => p.name || p.address);

  const threadId = await ensureThread(tenantId, {
    connector,
    externalThreadId: m.externalThreadId,
    title: m.threadTitle ?? m.subject ?? null,
    participants: all,
  });

  const text = searchableText(m);
  const hash = createHash('sha256').update(text).digest('hex');

  const doc: SourceDocument = {
    externalId: m.externalId,
    revision: hash,
    title: m.subject?.trim() || m.threadTitle?.trim() || 'Conversation',
    mimeType: 'text/plain',
    // A URI-shaped location, so the document is clearly not a file on disk but
    // still has a stable, readable identity in the UI and in exports.
    path: `${connector}://${m.externalThreadId}/${m.externalId}`,
    content: Buffer.from(text, 'utf8'),
    text,
    sourceUpdatedAt: m.occurredAt,
    // Readable by the account holder only. A conversation is private; granting
    // tenant: here would put every chat in front of everybody.
    principals: ownerId ? [`user:${ownerId}`] : [],
    unmappedReason: ownerId ? undefined : 'no owner resolved for connector account',
  };

  let documentId: string | null = null;
  let status: RecordResult['status'] = 'failed';
  try {
    const res = await ingestDocument(tenantId, connector, doc, ownerId);
    documentId = res.documentId;
    status = res.status === 'skipped' ? 'skipped' : 'indexed';
  } catch {
    // The conversational record still lands below, so a message that fails
    // extraction is visible in the conversation view and still searchable by
    // the FTS index on this table.
    status = 'failed';
  }

  if (documentId) {
    // metadata.ts derives a kind from the content; a message is not a report or
    // a note even when its body says those words, so state it explicitly.
    await queryAs(
      tenantId,
      `UPDATE documents
          SET doc_kind = 'message', author = $3, word_count = $4
        WHERE tenant_id = $1 AND id = $2`,
      [tenantId, documentId, m.senderName ?? m.senderAddress ?? null,
       m.bodyText.split(/\s+/).filter(Boolean).length],
    ).catch(() => undefined);
  }

  const saved = await queryAs<{ id: string }>(
    tenantId,
    `INSERT INTO messages
       (tenant_id, thread_id, connector, external_id, direction, sender_name, sender_address,
        recipients, occurred_at, subject, snippet, body_text, has_attachments, attachment_count,
        attachment_names, document_id, content_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15::text[],$16,$17)
     ON CONFLICT (tenant_id, connector, external_id) DO UPDATE
       SET direction = EXCLUDED.direction,
           sender_name = EXCLUDED.sender_name,
           sender_address = EXCLUDED.sender_address,
           recipients = EXCLUDED.recipients,
           occurred_at = EXCLUDED.occurred_at,
           subject = EXCLUDED.subject,
           snippet = EXCLUDED.snippet,
           body_text = EXCLUDED.body_text,
           has_attachments = EXCLUDED.has_attachments,
           attachment_count = EXCLUDED.attachment_count,
           attachment_names = EXCLUDED.attachment_names,
           document_id = COALESCE(EXCLUDED.document_id, messages.document_id),
           content_hash = EXCLUDED.content_hash,
           updated_at = now()
     RETURNING id`,
    [tenantId, threadId, connector, m.externalId, m.direction,
     m.senderName ?? null, m.senderAddress ?? null,
     JSON.stringify(m.recipients ?? []), m.occurredAt,
     m.subject ?? null, snippetOf(m.bodyText), m.bodyText,
     !!m.hasAttachments, m.attachmentNames?.length ?? 0,
     m.attachmentNames ?? [], documentId, hash],
  );

  // Thread rollup: recency and count drive the conversation list ordering.
  await queryAs(
    tenantId,
    `UPDATE message_threads t
        SET message_count = (SELECT count(*) FROM messages WHERE tenant_id = $1 AND thread_id = $2),
            last_message_at = (SELECT max(occurred_at) FROM messages WHERE tenant_id = $1 AND thread_id = $2),
            updated_at = now()
      WHERE t.tenant_id = $1 AND t.id = $2`,
    [tenantId, threadId],
  );

  return { messageId: saved.rows[0]!.id, documentId, status };
}

export interface ThreadRow {
  id: string;
  connector: string;
  title: string | null;
  participants: Participant[];
  last_message_at: string | null;
  message_count: number;
  snippet: string | null;
  last_sender: string | null;
  last_direction: string | null;
}

/** The conversation list. Newest thread first, one row per thread. */
export async function listThreads(
  tenantId: string,
  opts: { connector?: string; person?: string; q?: string; limit?: number; offset?: number } = {},
): Promise<ThreadRow[]> {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const offset = Math.max(0, opts.offset ?? 0);
  const params: unknown[] = [tenantId, limit, offset];
  const where: string[] = ['t.tenant_id = $1'];

  if (opts.connector) {
    params.push(opts.connector);
    where.push(`t.connector = $${params.length}`);
  }
  if (opts.person) {
    params.push(opts.person.trim().toLowerCase());
    where.push(`$${params.length} = ANY(t.participant_keys)`);
  }
  if (opts.q) {
    params.push(`%${opts.q.trim().toLowerCase()}%`);
    where.push(`(lower(coalesce(t.title,'')) LIKE $${params.length}
                 OR EXISTS (SELECT 1 FROM messages m
                             WHERE m.tenant_id = t.tenant_id AND m.thread_id = t.id
                               AND lower(coalesce(m.body_text,'')) LIKE $${params.length}))`);
  }

  const r = await queryAs<ThreadRow>(
    tenantId,
    `SELECT t.id, t.connector, t.title, t.participants,
            t.last_message_at, t.message_count,
            last.snippet, last.sender_name AS last_sender, last.direction AS last_direction
       FROM message_threads t
       LEFT JOIN LATERAL (
         SELECT snippet, sender_name, direction FROM messages m
          WHERE m.tenant_id = t.tenant_id AND m.thread_id = t.id
          ORDER BY m.occurred_at DESC NULLS LAST LIMIT 1
       ) last ON true
      WHERE ${where.join(' AND ')}
      ORDER BY t.last_message_at DESC NULLS LAST
      LIMIT $2 OFFSET $3`,
    params,
  );
  return r.rows;
}

export interface MessageRow {
  id: string;
  direction: string;
  sender_name: string | null;
  sender_address: string | null;
  recipients: Participant[];
  occurred_at: string | null;
  subject: string | null;
  snippet: string | null;
  body_text: string | null;
  has_attachments: boolean;
  attachment_names: string[];
  document_id: string | null;
}

/** One thread with its messages in reading order. */
export async function getThread(
  tenantId: string,
  threadId: string,
  limit = 500,
): Promise<{ thread: ThreadRow | null; messages: MessageRow[] }> {
  const t = await queryAs<ThreadRow>(
    tenantId,
    `SELECT id, connector, title, participants, last_message_at, message_count,
            NULL::text AS snippet, NULL::text AS last_sender, NULL::text AS last_direction
       FROM message_threads WHERE tenant_id = $1 AND id = $2`,
    [tenantId, threadId],
  );
  if (!t.rows[0]) return { thread: null, messages: [] };

  const m = await queryAs<MessageRow>(
    tenantId,
    `SELECT id, direction, sender_name, sender_address, recipients, occurred_at,
            subject, snippet, body_text, has_attachments, attachment_names, document_id
       FROM messages
      WHERE tenant_id = $1 AND thread_id = $2
      ORDER BY occurred_at ASC NULLS LAST
      LIMIT $3`,
    [tenantId, threadId, Math.min(2000, limit)],
  );
  return { thread: t.rows[0], messages: m.rows };
}

/** Totals for the conversation header and the empty state. */
export async function conversationStats(tenantId: string) {
  const r = await queryAs<{ connector: string; threads: number; messages: number; last_at: string | null }>(
    tenantId,
    // `connector` exists on both tables; unqualified it is ambiguous.
    `SELECT t.connector,
            count(DISTINCT t.id)::int AS threads,
            count(m.id)::int AS messages,
            max(m.occurred_at) AS last_at
       FROM message_threads t
       LEFT JOIN messages m ON m.tenant_id = t.tenant_id AND m.thread_id = t.id
      WHERE t.tenant_id = $1
      GROUP BY t.connector
      -- ORDER BY the alias "messages" would collide with the messages table.
      ORDER BY threads DESC`,
    [tenantId],
  );
  return r.rows;
}

/** Distinct people across threads, for the "with whom" filter. */
export async function listPeople(tenantId: string, connector?: string): Promise<string[]> {
  const params: unknown[] = [tenantId];
  let extra = '';
  if (connector) {
    params.push(connector);
    extra = ` AND connector = $${params.length}`;
  }
  const r = await queryAs<{ person: string }>(
    tenantId,
    `SELECT DISTINCT unnest(participant_keys) AS person
       FROM message_threads
      WHERE tenant_id = $1${extra} AND array_length(participant_keys, 1) > 0
      ORDER BY person LIMIT 400`,
    params,
  );
  // Only addresses and names that look like people, not internal noise.
  return r.rows.map((x) => x.person).filter((p) => p.length > 1);
}
