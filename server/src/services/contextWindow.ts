/**
 * The context window.
 *
 * A search answers "which items match". A context window answers "what is the
 * state of this subject": the documents, the conversations where it was
 * discussed, and a written summary of where things stand - in one view.
 *
 * This is the clearest expression of the Information Context Engine framing,
 * and it is mostly assembly work: documents are searched by the existing
 * pipeline, conversations were already stored by migration 0011, and the
 * summary is written by the local model over passages both sides contributed.
 *
 * Two rules the implementation holds to:
 *   - Conversations are filtered by the caller's own user id. Two people never
 *     see each other's threads, including through a shared subject.
 *   - The summary is built only from what was retrieved, and says so when it
 *     found too little. It never fills a gap with general knowledge.
 */
import { queryAs } from '../db.js';
import { complete, llmStatus } from './llm.js';
import { runSearch } from './searchPipeline.js';

export interface ContextSubject {
  subject: string;
  documents: Array<{
    id: string; title: string; connector: string; path: string | null;
    doc_kind: string | null; snippet: string; modified_at: string;
  }>;
  conversations: Array<{
    conversation_id: string;
    turns: Array<{ role: string; content: string; created_at: string }>;
    last_at: string;
    matched: number;
  }>;
  messages: Array<{
    id: string; thread: string; connector: string; snippet: string; at: string;
  }>;
  counts: { documents: number; messages: number; conversations: number; turns: number };
  summary: string | null;
  summary_model: string | null;
  enough_to_summarise: boolean;
}

/** Words worth matching on: drops the filler that would match everything. */
function terms(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9\u0900-\u097F]+/i)
    .filter((w) => w.length > 2);
}

export async function buildContextWindow(input: {
  tenantId: string;
  userId: string;
  principals: string[];
  subject: string;
  limit?: number;
}): Promise<ContextSubject> {
  const { tenantId, userId, principals, subject } = input;
  const limit = input.limit ?? 12;

  // ---- documents: reuse the real search pipeline so the results the context
  //      window shows are the same ones a search would have shown.
  const search = await runSearch({
    tenantId, q: subject, limit, sources: null, principals,
  } as never);

  // Hits arrive in one ranked list, but they are two different things: a file you
  // can open, and a line someone said. Mixing them under "Documents" made a chat
  // look like a document and buried the actual files.
  const allHits = search.hits ?? [];
  const isMessage = (h: (typeof allHits)[number]): boolean =>
    (h as { doc_kind?: string | null }).doc_kind === 'message'
    || ['whatsapp', 'gmail'].includes(String(h.source));

  const documents = allHits.filter((h) => !isMessage(h)).map((h) => ({
    id: h.document_id,
    title: h.title,
    connector: h.source,
    path: (h.path_segments ?? []).join(' / ') || null,
    doc_kind: (h as { doc_kind?: string | null }).doc_kind ?? null,
    snippet: (h.snippet ?? '').slice(0, 260),
    modified_at: h.modified_at,
  }));

  const messages = allHits.filter((h) => isMessage(h)).map((h) => ({
    id: h.document_id,
    thread: h.title,
    connector: h.source,
    snippet: (h.snippet ?? '').slice(0, 260),
    at: h.modified_at,
  }));

  // ---- conversations: this user's own threads, only. Matching is done in SQL
  //      with ILIKE per term so a multi-word subject does not require an exact
  //      phrase, and every matched turn belongs to the caller.
  const words = terms(subject).slice(0, 6);
  let conversations: ContextSubject['conversations'] = [];

  if (words.length > 0) {
    const like = words.map((w) => `%${w.replace(/[%_]/g, '')}%`);
    // conversation_turns carries no tenant or user of its own - both live on
    // the parent conversation - so scope through the join. Without it the
    // filter referenced columns that do not exist, and with the join omitted
    // entirely one person's threads would be visible to another.
    const conv = await queryAs<{ conversation_id: string; matched: string; last_at: string }>(
      tenantId,
      `SELECT t.conversation_id, count(*) AS matched, max(t.created_at) AS last_at
         FROM conversation_turns t
         JOIN conversations c ON c.id = t.conversation_id
        WHERE c.tenant_id = $1 AND c.user_id = $2
          AND (${like.map((_, i) => `lower(t.content) LIKE $${i + 3}`).join(' OR ')})
        GROUP BY t.conversation_id
        ORDER BY last_at DESC
        LIMIT 6`,
      [tenantId, userId, ...like],
    );

    for (const c of conv.rows) {
      const turns = await queryAs<{ role: string; content: string; created_at: string }>(
        tenantId,
        `SELECT t.role, left(t.content, 600) AS content, t.created_at
           FROM conversation_turns t
           JOIN conversations c ON c.id = t.conversation_id
          WHERE c.tenant_id = $1 AND c.user_id = $2 AND t.conversation_id = $3
          ORDER BY t.created_at
          LIMIT 12`,
        [tenantId, userId, c.conversation_id],
      );
      conversations.push({
        conversation_id: c.conversation_id,
        turns: turns.rows,
        last_at: c.last_at,
        matched: Number(c.matched),
      });
    }
  }

  const turnCount = conversations.reduce((a, c) => a + c.turns.length, 0);
  const enough = documents.length > 0 || messages.length > 0 || conversations.length > 0;

  // ---- the summary: written from retrieved material only.
  let summary: string | null = null;
  let model: string | null = null;

  if (enough && (await llmStatus()).provider !== 'none') {
    const docBlock = documents.slice(0, 8)
      .map((d, i) => `[D${i + 1}] ${d.title} (${d.doc_kind ?? 'document'}): ${d.snippet}`)
      .join('\n');
    const msgBlock = messages.slice(0, 8)
      .map((m, i) => `[M${i + 1}] ${m.thread} (${m.connector}): ${m.snippet}`)
      .join('\n');
    const convBlock = conversations.slice(0, 4)
      .map((c, i) => `[C${i + 1}] ` + c.turns.filter((t) => t.role === 'user')
        .map((t) => t.content.slice(0, 200)).join(' / '))
      .join('\n');

    const out = await complete({
      system:
        'You summarise the state of a subject for one organisation, using ONLY the material '
        + 'given. Write 3-5 sentences: what the material covers, what appears to have happened, '
        + 'and what is open. Cite the bracketed ids (e.g. [D1], [C1]) for the points you make. '
        + 'If the material is too thin to summarise honestly, say exactly that and stop.',
      user: `SUBJECT: ${subject}\n\nDOCUMENTS:\n${docBlock || '(none)'}\n\nMESSAGES:\n${msgBlock || '(none)'}\n\nCONVERSATIONS:\n${convBlock || '(none)'}`,
      maxTokens: 400,
      temperature: 0.2,
    });

    if (out) {
      summary = out.text.trim();
      model = out.model;
    }
  }

  return {
    subject,
    documents,
    messages,
    conversations,
    counts: {
      documents: documents.length,
      messages: messages.length,
      conversations: conversations.length,
      turns: turnCount,
    },
    summary,
    summary_model: model,
    enough_to_summarise: enough,
  };
}
