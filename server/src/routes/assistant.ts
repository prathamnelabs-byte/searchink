/**
 * Assistant endpoints.
 *
 * /ask is the one place that decides whether a question is about the user's files
 * or not - and it says which it was, so the UI never presents a general-knowledge
 * answer as if it came from a document.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireSession } from '../middleware/requestContext.js';
import { ask, summarizeDocument } from '../services/assistant.js';
import { createFromAnswer, detectAction } from '../services/assistantActions.js';
import {
  closeConversations, conversationTurns, ensureConversation, listConversations,
  renameConversation, setConversationPinned, deleteConversation,
  shareConversation, unshareConversation, sharedConversation,
} from '../services/conversation.js';
import { llmStatus } from '../services/llm.js';
import { requireFeature } from '../services/access.js';
import { usageStore } from '../services/llm.js';
import { findAmbiguities, resolutionHint, resolveOne } from '../services/disambiguation.js';

/** Route params are user input; a malformed id must be 400, not a 500 from PG. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s: string): boolean => UUID_RE.test(s);

const AskBody = z.object({
  resolved: z.object({
    mention: z.string(),
    name: z.string(),
    address: z.string().nullish(),
    source: z.string().nullish(),
  }).optional(),
  question: z.string().min(2).max(1000),
  limit: z.coerce.number().min(1).max(20).optional(),
  /** Continue a thread. Omitted or null starts a fresh conversation. */
  conversation_id: z.string().min(8).max(64).nullish(),
});

/**
 * Carry out a creation request: the answer text becomes a real file through the
 * generator and is indexed on the way in. Shared by the blocking and streaming
 * routes so the two can never drift apart.
 */
async function maybeCreate(
  question: string,
  who: { tenantId: string; userId: string; principals: string[] },
  answer: { answer: string; mode: string; created?: unknown },
): Promise<void> {
  const action = detectAction(question);
  if (action.kind !== 'create' || !answer.answer || answer.mode === 'analysis') return;
  // Never build a document out of a previous confirmation: "I created X as a
  // DOCX file…" is metadata, and indexing it makes the corpus quote itself back
  // on the next question about the same subject.
  if (answer.created || /^I created .+ as an? /i.test(answer.answer)) return;
  // Never write a file out of a refusal: "your files don't cover this" is not a
  // document, and once indexed it becomes a passage that later answers quote.
  if (/don'?t cover|does not cover|no information|could not find|not mentioned/i.test(answer.answer.slice(0, 200))) return;

  const created = await createFromAnswer({
    tenantId: who.tenantId,
    userId: who.userId,
    principals: who.principals,
    title: action.topic || 'Generated document',
    body: answer.answer,
    format: action.format,
    prompt: question,
  });
  answer.created = created;
  if (!('error' in created)) {
    const kb = Math.max(1, Math.round(created.bytes / 1024));
    answer.answer = `I created “${created.title}” as a ${created.format.toUpperCase()} file (${kb} KB) `
      + 'and added it to your index, so it is searchable like anything else.';
  }
}

export async function assistantRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/v1/ask', { preHandler: [requireSession, requireFeature('generate')] }, async (req, reply) => {
    const parsed = AskBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'question is required' });

    const who = {
      tenantId: req.user!.tenantId,
      userId: req.user!.userId,
      principals: req.principals?.principals ?? [],
    };
    // Ask before guessing. If the question names somebody who exists more than
    // once, list them instead of quietly picking one and sounding certain.
    let question = parsed.data.question;
    if (!parsed.data.resolved) {
      // Only proper nouns can be a person's name. Matching every token meant the
      // verb "agree" resolved to an email sender, and the hint it appended
      // ("… is Agri Asia 2026 <support@…> on gmail") then steered the whole
      // answer away from the documents. A name a user types is capitalised; an
      // ordinary word is not.
      const capitalised = (word: string): boolean => {
        if (!word) return false;
        // Split on non-letters and look for the same token with a leading capital.
        // Built this way on purpose: no dynamic regex, so no escaping surprises.
        return question
          .split(/[^A-Za-z]+/)
          .some((t) => {
            const c = t.charAt(0);
            return t.toLowerCase() === word.toLowerCase()
              && c === c.toUpperCase() && c !== c.toLowerCase();
          });
      };
      const ambiguous = (await findAmbiguities(who.tenantId, question))
        .filter((a) => capitalised(String(a.mention ?? '')));
      const askable = ambiguous.filter((a) => a.kind !== 'assume');
      if (askable.length) {
        return {
          answer: '',
          clarification: {
            // Each mention carries its own wording: "Which Kishan?" reads better
            // than a generic prompt, and the unknown-name case needs different words.
            question: askable[0]?.question ?? 'Which person do you mean?',
            mentions: askable,
          },
          conversation_id: parsed.data.conversation_id ?? null,
        };
      }
      // Exactly one plausible person: say so and answer. Interrupting to confirm
      // something the engine already knows is how a helper becomes a nuisance.
      for (const a of ambiguous) {
        const only = a.candidates[0];
        if (a.kind === 'assume' && only) {
          question = question + ' ' + resolutionHint({
            mention: a.mention, name: only.name, address: only.address, source: only.source,
          });
        }
      }
      // One person, no ambiguity: still name them in the query, so retrieval does
      // not search a misspelling and answer from an unrelated message.
      if (!parsed.data.resolved && (question === parsed.data.question)) {
        const one = await resolveOne(who.tenantId, question);
        if (one) {
          question = question + ' ' + resolutionHint({
            mention: one.token, name: one.person.name,
            address: one.person.address, source: one.person.source,
          });
        }
      }
    } else {
      // The choice becomes a sentence the retrieval step cannot misread.
      question = question + ' ' + resolutionHint(parsed.data.resolved);
    }

    // Token accounting is request-scoped so every model call inside ask(), however
    // deep, adds itself without threading a counter through the pipeline.
    const usageAcc = { in: 0, out: 0 };
    const answer = await usageStore.run(usageAcc, () => ask({
      ...who,
      q: question,
      limit: parsed.data.limit,
      conversationId: parsed.data.conversation_id ?? undefined,
      // A key holder gets an answer; only a signed-in person gets a history.
      persist: !req.apiKey,
    }));
    (reply as unknown as { usage?: { in: number; out: number } }).usage = usageAcc;
    await maybeCreate(question, who, answer);
    return answer;
  });

  /** "Understand this file" - used by the details panel. */
  app.get('/api/v1/documents/:id/summary', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const out = await summarizeDocument({ tenantId: req.user!.tenantId, documentId: id });
    if (!out) return reply.code(404).send({ error: 'document_not_found' });
    return out;
  });

  /** The whole thread, so the UI can render it as a chat. */
  app.get('/api/v1/assistant/conversation', { preHandler: requireSession }, async (req) => {
    const q = req.query as { id?: string };
    const conversationId = q.id || (await ensureConversation(req.user!.tenantId, req.user!.userId, '')).id;
    const turns = await conversationTurns(req.user!.tenantId, conversationId);
    return { conversation_id: conversationId, turns };
  });

  /** The caller's chat history, pinned first, newest first. */
  app.get('/api/v1/assistant/conversations', { preHandler: requireSession }, async (req) => {
    const items = await listConversations(req.user!.tenantId, req.user!.userId);
    return { items };
  });

  /** Rename and/or pin a chat. */
  app.patch('/api/v1/assistant/conversations/:id', { preHandler: requireSession }, async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    const body = (req.body ?? {}) as { title?: unknown; pinned?: unknown };
    if (!isUuid(id)) return reply.code(400).send({ error: 'invalid chat id' });

    let touched = false;
    if (typeof body.title === 'string') {
      touched = (await renameConversation(req.user!.tenantId, req.user!.userId, id, body.title)) || touched;
    }
    if (typeof body.pinned === 'boolean') {
      touched = (await setConversationPinned(req.user!.tenantId, req.user!.userId, id, body.pinned)) || touched;
    }
    if (!touched) return reply.code(404).send({ error: 'chat not found' });
    return { ok: true };
  });

  /** Delete a chat. Soft: it leaves every listing and its share link stops working. */
  app.delete('/api/v1/assistant/conversations/:id', { preHandler: requireSession }, async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    if (!isUuid(id)) return reply.code(400).send({ error: 'invalid chat id' });
    const ok = await deleteConversation(req.user!.tenantId, req.user!.userId, id);
    if (!ok) return reply.code(404).send({ error: 'chat not found' });
    return { ok: true };
  });

  /** Create a share link (idempotent: an existing token is reused). */
  app.post('/api/v1/assistant/conversations/:id/share', { preHandler: requireSession }, async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    if (!isUuid(id)) return reply.code(400).send({ error: 'invalid chat id' });
    const token = await shareConversation(req.user!.tenantId, req.user!.userId, id);
    if (!token) return reply.code(404).send({ error: 'chat not found' });
    return { token, path: `/share/${token}` };
  });

  /** Revoke a share link. */
  app.delete('/api/v1/assistant/conversations/:id/share', { preHandler: requireSession }, async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    if (!isUuid(id)) return reply.code(400).send({ error: 'invalid chat id' });
    const ok = await unshareConversation(req.user!.tenantId, req.user!.userId, id);
    if (!ok) return reply.code(404).send({ error: 'chat not found' });
    return { ok: true };
  });

  /**
   * Read a shared chat. Deliberately unauthenticated: the token is the
   * permission, and it can be revoked, which a session cannot.
   */
  app.get('/api/v1/shared/:token', async (req, reply) => {
    const token = String((req.params as { token?: string }).token ?? '');
    const chat = await sharedConversation(token);
    if (!chat) return reply.code(404).send({ error: 'not found' });
    return chat;
  });

  /**
   * The same answer, streamed as server-sent events.
   *
   * A local model takes 10–30 s; sending tokens as they are produced is the
   * difference between "the assistant is broken" and "the assistant is typing".
   * The final event carries the whole payload (evidence, visualiser, created
   * file, analysis), so the client never has to guess what it received.
   */
  app.post('/api/v1/ask/stream', { preHandler: requireSession }, async (req, reply) => {
    const parsed = AskBody.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'question is required' });

    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (payload: unknown): void => {
      try { reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`); } catch { /* client hung up */ }
    };

    try {
      // The streamed path gets the same guard as the plain one: when a question
      // names somebody who exists more than once, answer with a list of people
      // rather than streaming a confident guess.
      let question = parsed.data.question;
      if (!parsed.data.resolved) {
        const ambiguous = await findAmbiguities(req.user!.tenantId, question);
        const askable = ambiguous.filter((a) => a.kind !== 'assume');
        if (askable.length) {
          send({
            clarification: {
              question: askable[0]?.question ?? 'Which person do you mean?',
              mentions: askable,
            },
            conversation_id: parsed.data.conversation_id ?? null,
            answer: '',
          });
          reply.raw.end();
          return;
        }
        for (const a of ambiguous) {
          const only = a.candidates[0];
          if (a.kind === 'assume' && only) {
            question = question + ' ' + resolutionHint({
              mention: a.mention, name: only.name, address: only.address, source: only.source,
            });
          }
        }
        if (!parsed.data.resolved && question === parsed.data.question) {
          const one = await resolveOne(req.user!.tenantId, question);
          if (one) {
            question = question + ' ' + resolutionHint({
              mention: one.token, name: one.person.name,
              address: one.person.address, source: one.person.source,
            });
          }
        }
      } else {
        question = question + ' ' + resolutionHint(parsed.data.resolved);
      }

      const who = {
        tenantId: req.user!.tenantId,
        userId: req.user!.userId,
        principals: req.principals?.principals ?? [],
      };
      const answer = await ask({
        ...who,
        q: question,
        limit: parsed.data.limit,
        conversationId: parsed.data.conversation_id ?? undefined,
        persist: !req.apiKey,
        onToken: (text) => send({ type: 'token', text }),
      });
      await maybeCreate(parsed.data.question, who, answer);
      send({ type: 'done', answer });
    } catch (err) {
      send({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      reply.raw.end();
    }
  });

  /** Start fresh: the next question opens a new conversation. */
  app.post('/api/v1/assistant/conversation/new', { preHandler: requireSession }, async (req) => {
    const n = await closeConversations(req.user!.tenantId, req.user!.userId);
    return { closed: n, note: 'The next question starts a new conversation.' };
  });

  app.get('/api/v1/assistant/status', { preHandler: requireSession }, async () => {
    const s = await llmStatus();
    return {
      ...s,
      mode_note: s.available
        ? (s.private ? 'answering locally - nothing leaves this machine' : `answering via ${s.provider}`)
        : 'summaries fall back to verbatim passages with citations',
    };
  });
}
