/**
 * The assistant: answers questions from the user's own files and images, and -
 * when the question has nothing to do with them - says so and answers from the
 * model's own knowledge instead of pretending the files contained it.
 *
 * The separation is decided by evidence, not by intent-guessing: the retrieval
 * engine already computes whether the corpus is dense enough to answer from
 * (its density gate). If it refuses, the question is off-corpus. That keeps a
 * single source of truth for "do my files actually support this answer".
 */
import { config } from '../config.js';
import { queryAs } from '../db.js';
import { runSearch, type SearchHit } from './searchPipeline.js';
import {
  analyseContent, analyseCorpus, analysisTopic, createFromAnswer, detectAction,
  type AnalysisBlock, type CreatedBlock,
} from './assistantActions.js';
import { embedQueryText } from './media.js';
import { driveConfigured, driveStatus, searchDriveLive } from './driveSearch.js';
import { complete, completeStream, llmStatus } from './llm.js';
import { chatLabel, contactNames, searchMessages, threadWindow, chatLookup, chatDirection, parseDateScope, messagesInScope, resolveThread, threadHasPerson, chatAttachments, type ChatHit } from './messageSearch.js';
import { relatedNotes, resolveVaultSeeds, vaultGraphEvidence, type VaultSeed } from './obsidianVault.js';
import {
  appendTurn, conversationOwnedBy, recentTurns, startConversation, STATELESS_CONVERSATION,
} from './conversation.js';

export interface Evidence {
  document_id: string;
  title: string;
  connector: string;
  kind: 'file' | 'image' | 'video';
  snippet: string;
  modified_at: string;
  score: number;
  arm: 'index' | 'media' | 'drive' | 'graph';
  /** Real document facts, so the chat can visualise what it cited. */
  doc_kind?: string | null;
  word_count?: number | null;
  page_count?: number | null;
}

/** What the chat draws beside an answer — all of it measured, none of it invented. */
export interface AnswerVisual {
  documents: Array<{
    document_id: string; title: string; connector: string;
    kind: string | null; words: number | null; pages: number | null;
    date: string | null; snippet: string;
  }>;
  /** The cited material on a real time axis, oldest first. */
  timeline: Array<{ date: string; title: string; document_id: string; connector: string }>;
  /** Counted evidence by where it came from. */
  sources: Array<{ name: string; count: number }>;
  /** Numbers that appear in the cited text, so a figure can be checked at a glance. */
  figures: Array<{ value: string; document_id: string }>;
}

export interface AssistantAnswer {
  question: string;
  mode: 'grounded' | 'grounded_extractive' | 'general' | 'no_model' | 'analysis';
  answer: string;
  key_points: Array<{ title: string; point: string; document_id: string }>;
  evidence: Evidence[];
  facts: {
    sources_searched: string[];
    files_considered: number;
    images_considered: number;
    took_ms: number;
  };
  model: { used: boolean; provider: string | null; model: string | null; note: string | null };
  /** Everything the chat needs to draw the answer, all measured from the evidence. */
  visual: AnswerVisual;
  /** Present when the question asked for an analysis; every number is counted. */
  analysis?: AnalysisBlock;
  /** Present when the assistant wrote a file for the user. */
  created?: CreatedBlock | { error: string };
}

/** How much of the question must appear in a file before we answer from it. */
const RELEVANCE = 0.6;

const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'what', 'when', 'where', 'which', 'about', 'into', 'does', 'have', 'has', 'are', 'was', 'were', 'you', 'your', 'can', 'how', 'why', 'who', 'tell', 'give', 'show', 'me', 'my', 'of', 'in', 'on', 'to', 'is', 'it']);

function terms(q: string): string[] {
  return q.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2 && !STOP.has(t));
}

/**
 * How much of the question actually appears in a piece of text (0..1).
 *
 * Word-boundary matching with a small suffix tolerance, never raw substring:
 * "France" must not be satisfied by "franchise", or every business document
 * in the corpus would "answer" any question containing that word.
 */
function coverage(text: string, q: string): number {
  const t = terms(q);
  if (!t.length) return 0;
  const words = new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const near = (a: string, b: string): boolean => {
    if (a === b) return true;
    if (a.startsWith(b) && a.length - b.length <= 3) return true;   // vendors -> vendor
    if (b.startsWith(a) && b.length - a.length <= 3) return true;
    return false;
  };
  let hit = 0;
  for (const term of t) {
    for (const w of words) {
      if (near(w, term)) { hit++; break; }
    }
  }
  return hit / t.length;
}

function sentences(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 40 && s.length < 400);
}

/** Rank sentences by how much of the question they cover, preferring early ones. */
/**
 * The part of a document that answers the question — not its opening.
 *
 * Passages used to be `chunks.join(' ').slice(0, 1200)`, i.e. the first 1,200
 * characters. For a pitch deck that is the cover page: title, website, phone
 * number. The model then correctly reported that the passage said nothing about
 * the deck, and the answer looked like a retrieval failure when the content was
 * sitting in part 14 of 24.
 */
function bestChunkText(chunks: string[], q: string, budget: number): string {
  if (!chunks.length) return '';
  const qs = terms(q);
  const scored = chunks.map((text, i) => {
    const low = text.toLowerCase();
    const hits = qs.reduce((n, w) => (low.includes(w) ? n + 1 : n), 0);
    return { i, text, hits };
  });
  const keep = scored
    .slice()
    .sort((a, b) => b.hits - a.hits || a.i - b.i)
    .slice(0, 3)
    .sort((a, b) => a.i - b.i);
  let out = '';
  for (const part of keep) {
    const room = budget - out.length;
    if (room <= 120) break;
    out += (out ? '\n…\n' : '') + part.text.slice(0, room);
  }
  return out || chunks.join('\n').slice(0, budget);
}

function bestSentences(text: string, q: string, take = 3): string[] {
  const t = terms(q);
  const scored = sentences(text).map((s, i) => {
    const low = s.toLowerCase();
    const covered = t.filter((x) => low.includes(x)).length;
    const numbers = /\d/.test(s) ? 0.4 : 0;          // concrete facts are worth more
    return { s, i, score: covered * 2 + numbers - i * 0.02 };
  });
  return scored
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, take)
    .sort((a, b) => a.i - b.i)
    .map((x) => x.s);
}

/**
 * Everything the answer may draw on: the index (files), the CLIP fingerprints
 * (images and video keyframes) and live Drive. Each arm is permission-filtered
 * in SQL before it contributes.
 */
export async function gatherEvidence(input: {
  tenantId: string; principals: string[]; q: string; limit?: number;
}): Promise<{ evidence: Evidence[]; refused: boolean; searched: string[]; hits: SearchHit[] }> {
  const limit = input.limit ?? 8;
  const searched: string[] = [];
  const evidence: Evidence[] = [];

  // The name-resolution hint is appended so the index finds the right person, but
  // it carries that person's channel and their full name in capitals. Both
  // interfere: the channel word sent "what did we agree" down the message-only
  // path, and the extra capitals pushed the customer's own name out of the first
  // four terms, so the named-document lookup never ran on it. Everything that
  // reads intent or names uses the user's own words.
  const intentText = input.q.replace(/The person meant by[^.]*\./gi, ' ').trim();

  const result = await runSearch({
    // Ask for more than we will use. A message is short, so it ranks below
    // large documents on raw term frequency; taking only the first few hits
    // meant a question about an exchange never saw the exchange itself. The
    // conversation hits are lifted out below rather than left to the cut.
    tenantId: input.tenantId, q: input.q, limit: Math.max(limit, 30),
    sources: null, principals: input.principals,
  });
  searched.push('your indexed files');

  // Conversation first. When someone asks what was said or agreed, the message
  // IS the evidence - a report that merely mentions the same words is not.
  // A question that explicitly mentions mail or chat gets a larger message
  // quota, because its answer lives in the exchange rather than in a file.
  const CONV_HINT = /\b(whatsapp|chat|chats|message|messages|messaged|texted|said|says|told|reply|replied|conversation|conversations|email|emails|mailed|discussed|thread|who\s+said)\b/i;
  const wantsConversation = CONV_HINT.test(input.q);
  // A named document leads the evidence, always.
  const named = await docsNamedIn(input.tenantId, input.principals, intentText, 2).catch((e) => {
    if (process.env.ASK_DEBUG === '1') console.log('[named] lookup failed:', e?.message ?? e);
    return [];
  });
  if (process.env.ASK_DEBUG === '1') {
    console.log('[named] q=%j terms=%j rows=%j', intentText, namedTerms(intentText), named.map((d) => d.title));
  }
  for (const d of [...named].reverse()) {
    if (evidence.some((e) => e.document_id === d.id)) continue;
    evidence.unshift({
      document_id: d.id, title: d.title, connector: d.connector, kind: 'file',
      snippet: (d.snippet ?? '').slice(0, 700), modified_at: d.modified_at,
      score: 2.5 + (d.word_count ?? 0) / 100000, arm: 'index',
      doc_kind: d.doc_kind ?? null, word_count: d.word_count ?? null, page_count: d.page_count ?? null,
    });
  }

  // A WhatsApp row is a message even when its stored doc_kind says otherwise.
  // Splitting on doc_kind alone let chat through as if it were a document, so the
  // quota filled with messages and no file ever reached the model.
  const isChatHit = (h: SearchHit): boolean =>
    h.doc_kind === 'message' ||
    String((h as { source?: string }).source ?? '').toLowerCase() === 'whatsapp' ||
    String(h.title ?? '').startsWith('WhatsApp ·');
  const messageHits = result.hits.filter(isChatHit);
  const otherHits = result.hits.filter((h) => !isChatHit(h));

  // Chat must not crowd out the files.
  //
  // In a corpus holding tens of thousands of messages, a conversational phrasing
  // ("what did we agree about the discount") returns nothing but chat, and the
  // model then answers about the chat instead of the document that holds the
  // decision. The fix is a floor, not a bigger quota: when the fused search left
  // too few documents, ask again with the question words removed — "discount
  // agree rameshbhai" finds the approval; the full sentence does not.
  // Count real files, not notes: a vault note that mentions the subject is not
  // the record of it, and treating notes as documents let a question about a
  // quotation pass the floor on notes alone.
  const realFileHits = otherHits.filter((h) =>
    String((h as { source?: string }).source ?? '').toLowerCase() !== 'obsidian');
  if (realFileHits.length < 2) {
    const cleaned = input.q.toLowerCase()
      .replace(/\b(what|which|who|when|where|why|how|did|do|does|we|you|i|the|a|an|is|are|was|were|of|for|to|in|on|at|with|and|or|not|about|tell|me|please|give|show|from|that|this|it|be|been|has|have|had|can|could|should|would|summarise|summarize|explain)\b/g, ' ')
      .replace(/[^a-z0-9\s-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned.length >= 3 && cleaned !== input.q.toLowerCase().trim()) {
      const again = await runSearch({
        tenantId: input.tenantId, q: cleaned, limit: 20,
        sources: null, principals: input.principals,
      }).catch(() => ({ hits: [] as SearchHit[] }));
      const seenDocs = new Set(otherHits.map((h) => h.document_id));
      for (const h of again.hits ?? []) {
        if (isChatHit(h) || !h.document_id || seenDocs.has(h.document_id)) continue;
        seenDocs.add(h.document_id);
        otherHits.push(h);
        if (otherHits.length >= 6) break;
      }
    }
  }

  const msgQuota = wantsConversation ? 6 : 4;
  const totalQuota = wantsConversation ? Math.max(limit, 10) : Math.max(limit, 8);
  const rankedHits = [...messageHits.slice(0, msgQuota), ...otherHits].slice(0, totalQuota);

  // A document whose TITLE carries the question's terms is about the question.
  // Raw fusion score ranked a dashboard above the SearchInk deck itself, so the
  // model read five pages of something else first.
  const qTerms = [...new Set((input.q.toLowerCase().match(/\b[a-z0-9]{4,}\b/g) ?? []))].slice(0, 8);
  const titleScore = (t?: string | null): number => {
    const s = (t ?? '').toLowerCase();
    return qTerms.reduce((n, w) => (s.includes(w) ? n + 1 : n), 0);
  };
  const byTitleThenScore = (a: { title?: string | null; score: number }, b: { title?: string | null; score: number }) =>
    (titleScore(b.title) - titleScore(a.title)) || (b.score - a.score);
  const messageHitsOrdered = messageHits.slice(0, msgQuota);
  const orderedHits = [...messageHitsOrdered, ...otherHits.slice().sort(byTitleThenScore)].slice(0, totalQuota);
  const finalHits = orderedHits.length ? orderedHits : rankedHits;

  // The same file often exists twice (a re-scan, a "_d" copy, a failed retry).
  // Five near-identical passages crowd the real answer out of a small model's
  // context, so keep only the best-scoring copy of each title.
  const seenTitles = new Set<string>();
  for (const h of finalHits) {
    const titleKey = (h.title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (titleKey && seenTitles.has(titleKey)) continue;
    if (titleKey) seenTitles.add(titleKey);
    evidence.push({
      document_id: h.document_id, title: h.title, connector: h.source, kind: 'file',
      snippet: (h.snippet ?? '').slice(0, 700), modified_at: h.modified_at, score: h.score, arm: 'index',
      doc_kind: h.doc_kind ?? null, word_count: h.word_count ?? null, page_count: h.page_count ?? null,
    });
  }

  // ---- vault graph -----------------------------------------------------------
  // A note is a couple of hundred words, so in a corpus of tens of thousands of
  // documents it never reaches the ranked cut-off — even when its title is the
  // subject of the question. Waiting for a note to appear before expanding from it
  // (the old behaviour) therefore almost never fired.
  //
  // Two signals, cheapest first:
  //   1. title / alias / #tag resolution — high precision, no search needed
  //   2. a search scoped to the vault itself — a BM25 score is meaningful inside
  //      forty notes even though it is noise across forty thousand documents
  // The [[link]] graph then expands from whatever those two found.
  const seeds = await resolveVaultSeeds(input.tenantId, input.principals, input.q, 3).catch(() => [] as VaultSeed[]);

  const vaultHitIds = new Set<string>(seeds.map((s) => s.document_id));
  const vaultScoped = await runSearch({
    tenantId: input.tenantId, q: input.q, limit: 6,
    sources: ['obsidian'], principals: input.principals,
    // Six notes cannot clear a floor calibrated for forty thousand documents.
    bypassDensityGate: true,
  }).catch(() => ({ hits: [] as SearchHit[] }));
  for (const h of vaultScoped.hits ?? []) {
    if (!h.document_id || vaultHitIds.has(h.document_id)) continue;
    vaultHitIds.add(h.document_id);
    if (evidence.some((e) => e.document_id === h.document_id)) continue;
    evidence.push({
      document_id: h.document_id,
      title: h.title,
      connector: 'obsidian',
      kind: 'file',
      snippet: (h.snippet ?? '').slice(0, 700),
      modified_at: h.modified_at,
      score: 1.2 + (h.score ?? 0) * 0.1,
      arm: 'graph',
      doc_kind: 'note',
      word_count: h.word_count ?? null,
      page_count: h.page_count ?? null,
    });
  }

  for (const seed of seeds) {
    const already = evidence.find((e) => e.document_id === seed.document_id);
    if (already) {
      // The question names this note, so it leads rather than trailing the ranking.
      already.score = Math.max(already.score ?? 0, 1.5) + seed.score * 0.1;
      if (!already.snippet) already.snippet = seed.snippet.slice(0, 700);
      continue;
    }
    evidence.push({
      document_id: seed.document_id,
      title: seed.title,
      connector: 'obsidian',
      kind: 'file',
      snippet: seed.snippet.slice(0, 700),
      modified_at: '',
      score: 1.5 + seed.score * 0.1,
      arm: 'graph',
      doc_kind: 'note',
    });
  }

  // Expand one hop along the link graph from every note we resolved.
  const graphSeeds: VaultSeed[] = seeds.length
    ? seeds
    : [...vaultHitIds].slice(0, 2).map((id) => {
        const e = evidence.find((x) => x.document_id === id);
        return { document_id: id, title: e?.title ?? '', rel_path: '', why: '', score: 1, snippet: '' };
      });
  for (const n of await vaultGraphEvidence(input.tenantId, input.principals, graphSeeds, 3).catch(() => [])) {
    if (evidence.some((e) => e.document_id === n.document_id)) continue;
    evidence.push({
      document_id: n.document_id,
      title: n.title,
      connector: 'obsidian',
      kind: 'file',
      snippet: n.direction === 'out' ? `Links to ${n.seed_title}` : `Linked from ${n.seed_title}`,
      modified_at: '',
      score: 0.9,
      arm: 'graph',
      doc_kind: 'note',
    });
  }
  if (evidence.some((e) => e.connector === 'obsidian')) searched.push('your vault notes');
  if (process.env.ASK_DEBUG === '1') {
    console.log('[vault-debug] q=%s seeds=%d scoped=%d obsidianEvidence=%d principals=%s',
      input.q.slice(0, 50), seeds.length, (vaultScoped.hits ?? []).length,
      evidence.filter((e) => e.connector === 'obsidian').length, input.principals.join(','));
  }

  // images/videos by appearance
  try {
    const vec = await embedQueryText(input.q);
    if (vec) {
      const rows = (await queryAs<{
        document_id: string; title: string; connector: string; path: string | null; kind: string;
        sim: number; modified_at: string | null; width: number | null; height: number | null; duration_s: number | null;
      }>(
        input.tenantId,
        `SELECT d.id::text AS document_id, d.title, d.connector, d.path, mi.kind,
                MAX(1 - (f.embedding <=> $2::vector))::float AS sim,
                to_char(d.updated_at, 'YYYY-MM-DD') AS modified_at, mi.width, mi.height, mi.duration_s
           FROM media_frames f
           JOIN media_items mi ON mi.id = f.media_item_id
           JOIN documents d ON d.id = mi.document_id
          WHERE d.tenant_id = $1 AND d.status = 'indexed'
            AND EXISTS (SELECT 1 FROM acl_entries a
                         WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id
                           AND a.permission IN ('read','write','admin')
                           AND a.principal = ANY($3::text[]))
          GROUP BY d.id, d.title, d.connector, d.path, mi.kind, mi.width, mi.height, mi.duration_s
          ORDER BY sim DESC LIMIT 6`,
        [input.tenantId, `[${vec.join(',')}]`, input.principals],
      )).rows.filter((r) => r.sim >= config.MEDIA_MIN_SIM);
      if (rows.length) searched.push('your images and videos');
      for (const r of rows) {
        evidence.push({
          document_id: r.document_id, title: r.title, connector: r.connector,
          kind: r.kind === 'video' ? 'video' : 'image',
          snippet: r.kind === 'video'
            ? `Video${r.duration_s ? ` · ${Math.round(r.duration_s)}s` : ''}${r.width ? ` · ${r.width}×${r.height}` : ''} · looks like this`
            : `Image${r.width ? ` · ${r.width}×${r.height}` : ''} · looks like this`,
          modified_at: r.modified_at ?? '', score: Number(r.sim.toFixed(3)), arm: 'media',
        });
      }
    }
  } catch { /* media is one arm, never a hard dependency */ }

  // live Drive (files shared a minute ago are answerable too)
  try {
    if (driveConfigured() && (await driveStatus(input.tenantId)).connected) {
      const d = await searchDriveLive({ tenantId: input.tenantId, q: input.q, limit: 4 });
      if (d.hits.length) searched.push('Google Drive');
      for (const h of d.hits as Array<{ document_id?: string; title?: string; snippet?: string; score?: number; path_segments?: string[] }>) {
        evidence.push({
          document_id: String(h.document_id ?? ''), title: String(h.title ?? ''), connector: 'google-drive',
          kind: 'file', snippet: String(h.snippet ?? '').slice(0, 500), modified_at: '',
          score: Number(h.score ?? 0), arm: 'drive',
        });
      }
    }
  } catch { /* Drive is optional */ }

  // dedupe by document id, best first
  const seen = new Set<string>();
  const ordered = evidence
    .sort((a, b) => b.score - a.score)
    .filter((e) => {
      const k = e.document_id || e.title;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });

  // A vault note is 200 words; a 50-page report is 40,000. On raw score the note
  // always loses the last slot to something longer — so the evidence the question
  // is actually about never reaches the model. Reserve room for it, exactly as the
  // conversation arm reserves room for messages: the vault only contributes when
  // the query matched inside it, so this cannot plant a note on an unrelated query.
  // A document the question names is the source of the answer, so it leads and the
  // rest supports it. Without this the list was rebuilt purely on score, and a note
  // that merely shared a word ("10% uplift" against a "10% discount") outranked the
  // quotation itself — the model then blended the two and answered with the note's
  // numbers. Naming a document is an instruction, not a hint.
  const namedIds = new Set(named.map((d) => d.id));
  const namedOrdered = ordered.filter((e) => e.document_id && namedIds.has(e.document_id));
  const others = ordered.filter((e) => !(e.document_id && namedIds.has(e.document_id)));

  const VAULT_QUOTA = 3;
  const vaultTop = others.filter((e) => e.connector === 'obsidian').slice(0, VAULT_QUOTA);
  const rest = others.filter((e) => e.connector !== 'obsidian');
  // With a named document in hand, keep only a small supporting allowance so the
  // answer stays about that document.
  const budget = namedOrdered.length
    ? Math.min(Math.max(limit, 4), namedOrdered.length + 3)
    : Math.max(limit, vaultTop.length);
  const merged = [...namedOrdered, ...vaultTop, ...rest].slice(0, budget);
  if (process.env.ASK_DEBUG === '1') {
    console.log('[merge-debug] in=%d ordered=%d vault=%d rest=%d merged=%d connectors=%s',
      evidence.length, ordered.length, vaultTop.length, rest.length, merged.length,
      merged.map((e) => e.connector).join(','));
  }

  return { evidence: merged, refused: result.refused, searched: [...new Set(searched)], hits: result.hits };
}

async function documentChunks(tenantId: string, ids: string[]): Promise<Map<string, string[]>> {
  if (!ids.length) return new Map();
  const rows = await queryAs<{ document_id: string; text: string }>(
    tenantId,
    `SELECT c.document_id::text, c.text FROM chunks c
      WHERE c.tenant_id = $1 AND c.document_id = ANY($2::uuid[]) ORDER BY c.document_id, c.ordinal`,
    [tenantId, ids],
  ).catch(() => ({ rows: [] as Array<{ document_id: string; text: string }> }));
  const out = new Map<string, string[]>();
  for (const r of rows.rows) {
    const list = out.get(r.document_id) ?? [];
    list.push(r.text);
    out.set(r.document_id, list);
  }
  return out;
}

/**
 * Normalise a model's prose.
 *
 * A small local model ignores formatting instructions often enough to be
 * visible on screen, so the shape is enforced here rather than hoped for: drop a
 * leading "Here's / Based on" preamble, strip markdown headings and bold, and
 * collapse blank-line runs. The content is never altered, only its packaging.
 */
function normalizeAnswer(raw: string): string {
  let t = (raw ?? '').trim();
  if (!t) return t;
  // Models frequently emit typographic apostrophes; matching only ASCII ' lets
  // the whole preamble through, which is exactly how "here’s a summary…" stayed
  // on screen after the stripper was already running.
  t = t.replace(/^(?:here[\u2019']s|here\s+is|here\s+are)[^\n.]*[.:]\s*/i, '');
  t = t.replace(/^based\s+on[^\n.]*[,.:]\s*/i, '');
  t = t.replace(/^(?:sure|certainly|of\s+course)[,!.\u2014-]?\s*/i, '');
  t = t.replace(/^#{1,6}\s*/gm, '');
  t = t.replace(/\*\*(.+?)\*\*/g, '$1');
  t = t.replace(/__(.+?)__/g, '$1');
  t = t.replace(/\n{3,}/g, '\n\n');
  return t.trim();
}

const GROUNDED_SYSTEM = `You answer questions about the user's own documents, emails and chat messages, using only the numbered passages provided.

Write a short, natural answer:
- First sentence: the direct answer.
- Then up to three sentences of supporting detail, drawn from the passages.
- Cite the passage for each fact, like [2].
- Plain prose by default. Light formatting is allowed when it helps: **bold** a name, a date or a figure, and use "- " bullets when the answer is genuinely a list of items. No headings, no tables, no preamble such as "Here is" or "Based on the passages".
- If a passage is an email or a chat message, say who wrote it.
- Answer the question that was ASKED. "What is X" means explain what X is and what it does,
  synthesised across the passages. It does not mean describe the document that mentions X.
- Never make the document the subject. Do not write "this note is the starting point",
  "the knowledge base contains", or "this file explains". The subject is the thing asked about.
- Speak to the reader directly. Never say "the user", "the user's", or refer to them in the
  third person. Write "NeLabs builds...", not "NeLabs is the user's...".
- If a passage is a list of links, headings or an index page, it is a map, not evidence:
  use what it points to, not the list itself.
- If the passages do not answer the question, reply exactly: Your files don't cover this.
- Never invent names, dates, numbers or quotes.
- Before you answer, check every name, date and number you have written. Each one must
  appear verbatim in a passage. If you cannot point to the passage it came from, remove
  the whole clause rather than keeping it because it sounds right.
- Do not add background, history or context from your own knowledge, even when you are
  confident it is true. A detail the passages do not state must not appear, because the
  reader will assume it came from their files.`;

const CHAT_SYSTEM = `You answer questions about the user's own WhatsApp messages and emails.

The numbered items below are real messages from their account. Use ONLY them.

- Name the people involved and the date of each message you rely on.
- Quote short phrases when they matter, and cite the number of the message you took them from, like [2].
- If the messages do not contain the answer, say plainly that these messages do not cover it. Never fill the gap with what you think probably happened, and never invent content, names or dates.
- Summarise discussions: who said what, what was decided, what is still open.
- Use markdown: short paragraphs, bullet lists for separate points. 2-5 short paragraphs.`;

const GENERAL_SYSTEM = `You are a helpful, knowledgeable assistant. Answer conversationally and accurately, from your own knowledge.

- Lead with the answer, then the useful detail. 2–4 short paragraphs at most.
- Markdown is welcome when it aids reading: **bold** for a key term, "- " bullets for a list, \`code\` for code.
- Never mention passages, sources, files or a workspace — the user asked you a general question.
- If you are unsure, say what you are unsure about instead of inventing detail.`;

/**
 * A question that is plainly about the world rather than about the workspace.
 *
 * Kept deliberately narrow: a retrieval pass costs seconds, and skipping it is
 * only correct when nothing in the question could refer to the user's own
 * material. "What is a vector database" qualifies; "what is the internship
 * report about" does not, because it names a document.
 */
/**
 * Does the question name something that actually exists in the index?
 *
 * "Explain the SearchInk pitch deck" looks like a dictionary question to the
 * prefix heuristic, and answering it from the model's imagination is exactly the
 * failure being reported. A distinctive capitalised token that matches an indexed
 * document title means the question is about the user's own material.
 */
/** Words that carry no naming intent in a question. */
const COMMON = new Set(['what', 'who', 'when', 'where', 'why', 'how', 'which', 'explain', 'describe',
  'summarise', 'summarize', 'tell', 'give', 'show', 'list', 'please', 'can', 'could', 'would', 'should',
  'does', 'did', 'the', 'this', 'that', 'these', 'those', 'there', 'their', 'from', 'with', 'and', 'but',
  'for', 'are', 'was', 'were', 'has', 'have', 'had', 'will', 'into', 'about', 'over', 'after', 'before']);

/** The distinctive names a question uses — a capitalised token ("SearchInk") or a
 *  long lowercase one ("searchink"). */
function namedTerms(q: string): string[] {
  const caps = (q.match(/\b[A-Z][A-Za-z0-9]{3,}\b/g) ?? []).filter((t) => !COMMON.has(t.toLowerCase()));
  const longs = (q.toLowerCase().match(/\b[a-z]{9,}\b/g) ?? []).filter((t) => !COMMON.has(t));
  // Longest first: a customer or product name is the most distinctive word in
  // the question, and a title match on it is worth more than on "report".
  return [...new Set([...caps, ...longs].map((t) => t.toLowerCase()))]
    .sort((a, b) => b.length - a.length)
    .slice(0, 4);
}

/**
 * The documents whose TITLE carries a distinctive name from the question.
 *
 * Retrieval ranks by term frequency across every document, so a question like
 * "explain the SearchInk pitchdeck" loses the deck to files that merely repeat
 * everyday words ("details", "explain", "visually"). When the question names a
 * document, that document is fetched directly instead of being left to the cut.
 */
async function docsNamedIn(
  tenantId: string,
  principals: string[],
  q: string,
  limit: number,
): Promise<Array<{
  id: string; title: string; connector: string; modified_at: string; snippet: string | null;
  doc_kind: string | null; word_count: number | null; page_count: number | null;
}>> {
  const terms = namedTerms(q);
  if (!terms.length) return [];
  // namedTerms() only ever yields [a-z0-9]+ tokens, so no regex escaping is needed.
  const patterns = terms.map((t) => `(^|[^a-z0-9])${t}([^a-z0-9]|$)`);
  const res = await queryAs<{
    id: string; title: string; connector: string; modified_at: string; snippet: string | null;
    doc_kind: string | null; word_count: number | null; page_count: number | null;
  }>(
    tenantId,
    `SELECT d.id, d.title, d.connector,
            to_char(d.updated_at, 'YYYY-MM-DD') AS modified_at,
            d.doc_kind, d.word_count, d.page_count,
            (SELECT left(c.text, 700) FROM chunks c
              WHERE c.document_id = d.id AND c.tenant_id = d.tenant_id
              ORDER BY c.ordinal LIMIT 1) AS snippet
       FROM documents d
      WHERE d.tenant_id = $1 AND d.status = 'indexed'
        AND d.title ~* ANY($2::text[])
        AND EXISTS (SELECT 1 FROM acl_entries a
                     WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id
                       AND a.permission IN ('read','write','admin')
                       AND a.principal = ANY($3::text[]))
      ORDER BY d.word_count DESC NULLS LAST
      LIMIT $4`,
    [tenantId, patterns, principals, limit],
  ).catch(() => ({ rows: [] as never[] }));
  return res.rows;
}

async function namesIndexedTitle(tenantId: string, q: string): Promise<boolean> {
  const caps = (q.match(/\b[A-Z][A-Za-z0-9]{3,}\b/g) ?? []).filter((t) => !COMMON.has(t.toLowerCase()));
  const longs = (q.toLowerCase().match(/\b[a-z]{9,}\b/g) ?? []).filter((t) => !COMMON.has(t));
  const terms = [...new Set([...caps, ...longs].map((t) => t.toLowerCase()))].slice(0, 4);

  // Vault notes are the user's own knowledge base. A question whose content words
  // appear in a note is about their notes — "what is the maximum discount sales
  // can offer" must find "Discounting rules", not be answered from general policy
  // folklore. Restricted to vault notes on purpose: the wider corpus is full of
  // downloads and exports whose incidental word matches would ground everything.
  const contentWords = [...new Set((q.toLowerCase().match(/[a-z][a-z0-9-]{3,}/g) ?? []))]
    .filter((w) => !COMMON.has(w)).slice(0, 5);
  if (contentWords.length) {
    const vaultHit = await queryAs<{ n: string }>(
      tenantId,
      `SELECT count(*)::text AS n
         FROM chunks c
         JOIN obsidian_notes n ON n.document_id = c.document_id AND n.tenant_id = c.tenant_id
        WHERE c.tenant_id = $1
          AND to_tsvector('english', c.text) @@ to_tsquery('english', $2)`,
      [tenantId, contentWords.map((w) => `${w}:*`).join(' & ')],
    ).catch(() => ({ rows: [] as { n: string }[] }));
    if (Number(vaultHit.rows[0]?.n ?? 0) > 0) return true;
  }

  if (!terms.length) return false;
  // Word boundary, not ILIKE: "SearchInk_Pitch_2026" must match "searchink".
  const patterns = terms.map((t) => `(^|[^a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`);
  const res = await queryAs<{ n: string }>(
    tenantId,
    `SELECT count(*)::text AS n FROM documents
      WHERE tenant_id = $1 AND status = 'indexed'
        AND title ~* ANY($2::text[])`,
    [tenantId, patterns],
  ).catch(() => ({ rows: [] as { n: string }[] }));
  return Number(res.rows[0]?.n ?? 0) > 0;
}

function looksGeneral(q: string): boolean {
  const s = q.toLowerCase().trim();
  if (/\b(file|files|document|documents|doc|email|emails|mail|mails|inbox|chat|chats|message|messages|msg|msgs|text|texts|whatsapp|attachment|invoice|quotation|contract|spreadsheet)\b/.test(s)) {
    return false;
  }
  // A date makes it a question about the user's own day, never a dictionary one.
  if (/\b(today|yesterday|tonight|this week|this month)\b/.test(s)) return false;
  if (/\b(my|our|mine|we|i've|i have)\b/.test(s)) return false;
  return /^(what is|what are|what's|what was|who is|who was|who are|who won|who invented|who discovered|explain|define|how do|how does|how to|how can|why|when was|when did|in which year|what year|difference between|compare|tell me about)\b/.test(s);
}

/**
 * Answer a question.
 *
 * grounded            - passages exist and a model wrote the answer from them
 * grounded_extractive - passages exist, no model: verbatim sentences with citations
 * general             - nothing relevant in the files; the model answers on its own
 * no_model            - nothing relevant and no model: say exactly that
 */
/** A connector id in the words a reader expects. */
function sourceLabel(connector: string): string {
  const c = (connector || '').toLowerCase();
  if (c === 'whatsapp') return 'WhatsApp';
  if (c === 'gmail') return 'Gmail';
  if (c === 'gdrive' || c === 'google-drive') return 'Google Drive';
  if (c.startsWith('local-')) {
    const seg = c.slice(6).replace(/-/g, ' ');
    return seg.charAt(0).toUpperCase() + seg.slice(1);
  }
  return connector || 'Files';
}

/**
 * Turn the cited evidence into something the chat can draw.
 *
 * Every field is measured from the passages that were actually used — the
 * document's own word and page counts, its own date, numbers that appear in its
 * own text. Nothing is estimated, and an absent value stays absent so the chart
 * can say "not recorded" instead of drawing a zero that looks like a fact.
 */
function buildVisual(evidence: Evidence[]): AnswerVisual {
  const docs = evidence.filter((e) => e.kind === 'file');

  const documents = docs.slice(0, 8).map((e) => ({
    document_id: e.document_id,
    title: e.title,
    connector: e.connector,
    kind: e.doc_kind ?? null,
    words: typeof e.word_count === 'number' ? e.word_count : null,
    pages: typeof e.page_count === 'number' ? e.page_count : null,
    date: e.modified_at ?? null,
    snippet: (e.snippet || '').replace(/\s+/g, ' ').slice(0, 220),
  }));

  const timeline = docs
    .filter((e) => !!e.modified_at)
    .map((e) => ({ date: e.modified_at, title: e.title, document_id: e.document_id, connector: e.connector }))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .slice(0, 10);

  const counts = new Map<string, number>();
  for (const e of evidence) {
    const name = sourceLabel(e.connector);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const sources = [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);

  // Figures quoted from the cited text, so a number in an answer can be checked
  // against its source at a glance.
  const figures: Array<{ value: string; document_id: string }> = [];
  const seenFigure = new Set<string>();
  for (const e of docs) {
    const found = (e.snippet || '').match(/(?:₹|Rs\.?|INR|\$)\s?[\d,]+(?:\.\d+)?|\b\d+(?:\.\d+)?\s?%/g) ?? [];
    for (const v of found) {
      const key = v.trim();
      if (seenFigure.has(key)) continue;
      seenFigure.add(key);
      figures.push({ value: key, document_id: e.document_id });
      if (figures.length >= 6) break;
    }
    if (figures.length >= 6) break;
  }

  return { documents, timeline, sources, figures };
}

export async function ask(input: {
  tenantId: string; userId: string; principals: string[]; q: string; limit?: number;
  /** Continue an existing thread. Omitted means a NEW conversation. */
  conversationId?: string;
  /**
   * Whether to remember this exchange. Browser sessions do; an API caller asks a
   * question and leaves, so its words must not become part of the stored record.
   * Defaults to true.
   */
  persist?: boolean;
  /** Called with each fragment as the model writes, for a streaming transport. */
  onToken?: (chunk: string) => void;
}): Promise<AssistantAnswer & { conversation_id: string }> {
  const started = Date.now();
  const q = input.q.trim();

  // A follow-up refers to whatever the last exchange established ("the penalty
  // clause"), so the conversation is opened BEFORE retrieval and its turns are
  // carried into the prompt.
  //
  // But reuse must be EXPLICIT. Picking up "whatever conversation this user
  // touched in the last two hours" meant every new question inherited the
  // previous answer as context, so one wrong answer repeated itself forever and
  // an unrelated question was answered from the earlier topic.
  const conversation = input.persist === false
    ? STATELESS_CONVERSATION
    : input.conversationId
      ? await conversationOwnedBy(input.tenantId, input.userId, input.conversationId)
        ?? (await startConversation(input.tenantId, input.userId, q))
      : await startConversation(input.tenantId, input.userId, q);
  const history = await recentTurns(input.tenantId, conversation.id);

  // ---- an analysis request is answered by COUNTING, not by generating ----
  // "How many documents per month" has an exact answer in the index, so asking a
  // small model to guess it would be strictly worse than the numbers themselves.
  const action = detectAction(q);
  if (action.kind === 'analyse') {
    // The subject is whatever the question is ABOUT, with the instruction
    // stripped — never the raw sentence. This branch used to keep its own
    // stripper for the "about one document" case, and that path is exactly how
    // "give me an analysis of the searchink pitch deck" ended up searching for
    // its own wording, matching nothing, and reporting an empty result.
    const subject = (analysisTopic(q) || action.topic).trim();

    const analysis = await analyseCorpus(input.tenantId, input.principals, subject);

    // The index census above answers "how many". When the request named a subject,
    // the useful answer is what those particular documents say, so read them and
    // report their own vocabulary and key lines. The census stays as background
    // rather than being the whole answer.
    let written: string | null = null;
    if (subject.length >= 3) {
      const content = await analyseContent(input.tenantId, input.principals, subject).catch(
        () => ({ charts: [], key_points: [], passages: [] as Array<{ n: number; title: string; text: string }> }),
      );
      if (content.passages.length) {
        // The content charts describe what the material SAYS. The census bars
        // describe how many files the index holds — background, not an answer —
        // so they are dropped instead of sitting above the content. The activity
        // line stays because it is about this subject over time.
        const activity = analysis.charts.filter((c) => c.kind === 'line');
        analysis.charts = [...content.charts, ...activity];
        analysis.content = {
          summary: null,
          key_points: content.key_points,
          documents_read: content.passages.length,
        };
        const block = content.passages
          .map((p) => `[${p.n}] ${p.title}\n${p.text}`)
          .join('\n\n');
        const out = await complete({
          system:
            'You analyse a set of documents for their owner. Using ONLY the passages, write 3-4 sentences ' +
            'saying what this material is about, what it establishes and anything notable. Cite the passage ' +
            'numbers you rely on as [1], [2]. Do not mention counts of files. If the passages do not cover ' +
            'the subject, say so in one sentence.',
          user: `Subject: ${subject}\n\n${block}`,
          maxTokens: 320,
          temperature: 0.2,
        }).catch(() => null);
        if (out?.text?.trim()) {
          written = out.text.trim();
          analysis.content.summary = written;
        }
      }
    }

    const figures = analysis.figures
      .filter((f) => f.value > 0)
      .map((f) => `${f.label}: ${f.value.toLocaleString('en-IN')}`)
      .join(' · ');
    // "Nothing to analyse" is not the same as "nothing known". When the content
    // pass found no passages, answer the question the ordinary way instead of
    // reporting an empty study.
    // The model sometimes answers "the passages do not contain…" instead of
    // writing an analysis. That is a retrieval miss wearing a sentence, so treat
    // it the same as having nothing and answer normally.
    const weakAnalysis = !written ||
      /do(?:es)? not contain|do(?:es)? not address|cannot find|not mentioned|not present|no (?:direct )?information|unable to find|none of which|are not present/i.test(written);
    if (weakAnalysis) {
      const plain = q
        .replace(/\b(analyse|analyze|breakdown|break down|compare|statistics|stats|trends?)\b/gi, ' ')
        .replace(/\s{2,}/g, ' ').trim();
      if (plain && plain !== q) {
        const grounded = await ask({ ...input, q: plain, conversationId: conversation.id });
        return { ...grounded, mode: 'analysis' };
      }
    }
    const answer = written ?? [analysis.headline, figures].filter(Boolean).join('\n\n');
    await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: answer }).catch(() => {});
    return {
      question: q,
      mode: 'analysis',
      answer,
      key_points: [],
      evidence: [],
      facts: { sources_searched: [], files_considered: 0, images_considered: 0, took_ms: Date.now() - started },
      model: { used: false, provider: null, model: null, note: null },
      visual: { documents: [], timeline: [], sources: [], figures: [] },
      analysis,
      conversation_id: conversation.id,
    };
  }

  // ---- a plainly general question skips retrieval entirely ----
  // Retrieval costs seconds and can only mislead here: nothing in "what is a
  // vector database" refers to this workspace, so answering straight from the
  // model is both faster and more accurate than grounding it in a stray PDF.
  // A question that names a customer or a document is not a general question, even
  // when it is phrased like one. "What did we offer Rameshbhai" passed looksGeneral
  // and was answered from the model's own imagination — a free trial that does not
  // exist. Naming something in the index must force retrieval.
  const generalNamed = looksGeneral(q)
    ? await docsNamedIn(input.tenantId, input.principals, q, 1).catch(() => [])
    : [];
  if (looksGeneral(q) && !generalNamed.length && !(await namesIndexedTitle(input.tenantId, q))) {
    const modelStatus = await llmStatus();
    if (modelStatus.available) {
      const prior = history
        .slice(-6)
        .map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.content}`)
        .join('\n');
      const prompt = (prior ? `Conversation so far:\n${prior}\n\n` : '') + q;
      const out = input.onToken
        ? await completeStream(
            { system: GENERAL_SYSTEM, user: prompt, maxTokens: 900, temperature: 0.4 },
            input.onToken,
          )
        : await complete({ system: GENERAL_SYSTEM, user: prompt, maxTokens: 900, temperature: 0.4 });
      if (out) {
        const answer = out.text.trim();
        await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: answer }).catch(() => {});
        return {
          question: q,
          mode: 'general',
          answer,
          key_points: [],
          evidence: [],
          facts: { sources_searched: [], files_considered: 0, images_considered: 0, took_ms: Date.now() - started },
          model: { used: true, provider: out.provider, model: out.model, note: null },
          visual: { documents: [], timeline: [], sources: [], figures: [] },
          conversation_id: conversation.id,
        };
      }
    }
  }

  // A date window is shared by the file and the message questions below.
  const scope = parseDateScope(q);

  // ---- "the sales report from Vishwas's chat, last month" ----
  // Two questions in one: WHICH file, and WHEN it was sent. The attachment name and
  // its message date answer both. The file's contents are only readable when the same
  // name is separately indexed on disk — WhatsApp stores the name, not the bytes.
  const fileWord = /\b(report|reports|file|files|pdf|docx?|xlsx?|csv|sheet|spreadsheet|attachment|document|documents)\b/i.test(q);
  const personQ = /\b(?:chat|chats|whatsapp|messages?|msgs?)\s+(?:of|with|from)\s+([A-Za-z][\w.'-]*)/i.exec(q)
    || /\b(?:did|does|has|have)\s+([A-Z][a-z][\w.'-]*)\s+(?:send|sent|share|shared|message[ds]?)/.exec(q)
    || /\b([A-Z][a-z][\w.'-]*)\s+(?:sent|shared|send|messaged)\b/.exec(q)
    || /\bfrom\s+(?:the\s+)?(?:whatsapp|chat)?\s*([A-Z][a-z][\w.'-]*)\b/.exec(q)
    || /([A-Z][a-z]{2,})'s\s+(?:chat|whatsapp|messages?)/.exec(q);
  const personName = personQ ? String(personQ[1] ?? '').trim() : '';

  if (fileWord && (personName || scope || /\b(chat|chats|whatsapp|group)\b/i.test(q))) {
    const att = await chatAttachments(input.tenantId, {
      hint: q,
      scope: scope ?? null,
      connectors: /\b(email|emails|mail|gmail)\b/i.test(q) && !/\bwhatsapp|chat\b/i.test(q) ? ['gmail'] : ['whatsapp', 'gmail'],
      documentsOnly: true,
      strict: !!personName,
      limit: 20,
    }).catch(() => ({ threads: [], files: [] }));

    const when = (iso: string | null): string => {
      const d = new Date(iso ?? '');
      return Number.isNaN(d.getTime())
        ? ''
        : d.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    };
    const onlyThread = att.threads.length === 1 ? att.threads[0] : null;
    // When the question resolved to one specific chat, name that chat — "Kishan's
    // chats" is wrong for a file he dropped in a group.
    const who = onlyThread
      ? `**${onlyThread.title}**`
      : personName
        ? `**${personName}**'s chats`
        : 'your chats';
    const window = scope ? ` · ${scope.label}` : '';

    if (!att.files.length) {
      const seen = att.threads.length
        ? ` I checked: ${att.threads.slice(0, 4).map((t) => t.title).join(', ')}.`
        : '';
      const answer = `No files were shared in ${who}${window}.${seen}`;
      await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: answer }).catch(() => {});
      return {
        question: q,
        mode: 'grounded_extractive',
        answer,
        key_points: [],
        evidence: [],
        facts: { sources_searched: ['whatsapp', 'gmail'], files_considered: 0, images_considered: 0, took_ms: Date.now() - started },
        model: { used: false, provider: null, model: null, note: null },
        visual: { documents: [], timeline: [], sources: [], figures: [] },
        conversation_id: conversation.id,
      };
    }

    const lines = att.files.slice(0, 8).map((f, i) => {
      const name = f.names[0] || 'attachment';
      const dir = f.direction === 'out' ? 'You sent it' : `Sent by ${f.sender || 'them'}`;
      const readable = f.document_id ? ' · contents indexed' : ' · contents not on this device';
      return `- **${name}** — ${dir}, ${when(f.occurred_at)} \u00b7 ${f.thread_title} [${i + 1}]${readable}`;
    });
    const head = `Files in ${who}${window} \u2014 ${att.files.length} found`;
    const tail = att.files.some((f) => !f.document_id)
      ? '\n\n_WhatsApp keeps the file name and the message, not the file itself, so I can tell you what was sent and when — opening the contents needs the file saved on this machine._'
      : '';
    const answer = `${head}\n\n${lines.join('\n')}${tail}`;

    const attEvidence: Evidence[] = att.files.slice(0, 8).map((f, i) => ({
      document_id: f.document_id || f.thread_id,
      title: `${f.names[0] || 'attachment'} \u00b7 ${f.thread_title} \u00b7 ${when(f.occurred_at)}`,
      connector: f.document_id ? 'local' : 'whatsapp',
      kind: 'file' as const,
      snippet: (f.body || '').slice(0, 300),
      modified_at: (f.occurred_at ?? '').slice(0, 10),
      score: Math.max(0.01, 1 - i * 0.01),
      arm: 'index' as const,
      doc_kind: f.document_id ? undefined : null,
    }));
    await appendTurn(input.tenantId, conversation.id, { role: 'user', content: q }).catch(() => {});
    await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: answer }, attEvidence).catch(() => {});
    return {
      question: q,
      mode: 'grounded',
      answer,
      key_points: [],
      evidence: attEvidence,
      facts: { sources_searched: ['whatsapp', 'gmail'], files_considered: att.files.length, images_considered: 0, took_ms: Date.now() - started },
      model: { used: false, provider: null, model: null, note: 'attachment inventory' },
      visual: { documents: [], timeline: [], sources: [], figures: [] },
      conversation_id: conversation.id,
    };
  }

  // ---- "what came in today / yesterday / this week?" ----
  // A date is a range, not a keyword: "today" is in no message body, so the
  // relevance path returns old messages and looks broken.
  const scopeIntent = !!scope
    && /\b(messag\w*|email|emails|mail|mails|inbox|whatsapp|chat|chats|said|say|sent|send|sending|received|receive|activity|anything|new|text|texts|texted|reply|replied|write|wrote)\b/i.test(q);

  if (scope && scopeIntent) {
    const asksMail = /\b(email|emails|mail|mails|inbox|gmail)\b/i.test(q);
    const asksWa = /\b(whatsapp|whatsap|chat|chats|text|texts)\b/i.test(q);
    const conns = asksMail && !asksWa ? ['gmail'] : asksWa && !asksMail ? ['whatsapp'] : null;
    const dir = chatDirection(q);
    // "what did Khetan send today" is one thread; "what came in today" is all of them.
    let scopedThread = await resolveThread(input.tenantId, q, conns?.[0] ?? null).catch(() => null);
    // A thread only counts as "theirs" if that person is genuinely in it. Name
    // matching alone once returned a different contact's conversation.
    if (scopedThread && /(?:to|from|with|of)\s+(?:the\s+)?([A-Za-z][A-Za-z'-]{2,})/i.test(q)) {
      const who = (/(?:to|from|with|of)\s+(?:the\s+)?([A-Za-z][A-Za-z'-]{2,})/i.exec(q)?.[1]) ?? '';
      // Fail closed: if the check itself breaks, do not assume the thread is
      // theirs. Assuming yes is how another contact's chat became the answer.
      const really = await threadHasPerson(input.tenantId, scopedThread.id, who).catch(() => false);
      if (!really) scopedThread = null;
    }
    const inScope = (threadId: string | null) => messagesInScope(input.tenantId, scope, {
      connectors: conns,
      direction: dir === 'both' ? null : dir,
      threadId,
      limit: 500,
    }).catch(() => [] as ChatHit[]);

    // Was a person actually named? "of the vrushabh" is a person; "on whatsapp
    // today" is not. This decides whether a missing match may fall back to every
    // conversation, which is how a question about one contact was answered with
    // somebody else's chat.
    const personMention = /(?:to|from|with|of)\s+(?:the\s+)?([A-Za-z][A-Za-z'-]{2,})/i.exec(q);
    const mentionsPerson = Boolean(personMention) && !/^(me|you|him|her|them|us|everyone|someone|today|yesterday)$/i
      .test(personMention?.[1] ?? '');

    if (mentionsPerson && !scopedThread) {
      const who = personMention?.[1] ?? 'that person';
      const contacts = await contactNames(input.tenantId, 6, 'whatsapp').catch(() => []);
      const known = contacts.length ? ' Contacts I can see: ' + contacts.join(', ') + '.' : '';
      const answer = `I have no WhatsApp contact called "${who}", so I cannot show their messages.${known} `
        + 'Threads are stored under phone numbers, so a name only matches once that contact is saved on the phone.';
      await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: answer }).catch(() => {});
      return {
        question: q,
        mode: 'grounded_extractive',
        answer,
        key_points: [],
        evidence: [],
        facts: {
          sources_searched: ['whatsapp'],
          files_considered: 0,
          images_considered: 0,
          took_ms: Date.now() - started,
        },
        conversation_id: conversation.id,
      } as unknown as Awaited<ReturnType<typeof ask>>;
    }

    let rows = await inScope(scopedThread?.id ?? null);
    // Only widen when nobody was named: a nameless "what came in today" should
    // still show everything. With a named person, showing everyone else's chat
    // would be worse than showing nothing.
    if (!rows.length && scopedThread && !mentionsPerson) rows = await inScope(null);

    const where = conns?.includes('gmail') ? 'email' : conns?.includes('whatsapp') ? 'WhatsApp messages' : 'messages and email';
    const timeOf = (iso: string | null): string => {
      const d = new Date(iso ?? '');
      return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
    };

    if (!rows.length) {
      const when = scope.label === 'Today' ? 'today so far' : `on ${scope.label.toLowerCase()}`;
      const answer = `No ${where} ${when}.`;
      await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: answer }).catch(() => {});
      return {
        question: q,
        mode: 'grounded_extractive',
        answer,
        key_points: [],
        evidence: [],
        facts: {
          sources_searched: conns ?? ['whatsapp', 'gmail'],
          files_considered: 0,
          images_considered: 0,
          took_ms: Date.now() - started,
        },
        model: { used: false, provider: null, model: null, note: null },
        visual: { documents: [], timeline: [], sources: [], figures: [] },
        conversation_id: conversation.id,
      };
    }

    // Group by conversation so the answer reads as "who, where, when".
    const groups = new Map<string, ChatHit[]>();
    for (const r of rows) {
      const key = r.thread_title || r.subject || 'Conversation';
      const list = groups.get(key) ?? [];
      list.push(r);
      groups.set(key, list);
    }
    const blocks: string[] = [];
    for (const [title, msgs] of groups) {
      if (blocks.length >= 6) break;
      const first = msgs[0];
      const kind = first?.connector === 'whatsapp' ? 'WhatsApp' : first?.connector === 'gmail' ? 'Email' : (first?.connector ?? 'message');
      const lines = msgs.slice(0, 3).map((m) => {
        const who = m.direction === 'out' ? 'You' : (m.sender || title);
        return `- **${who}** · ${timeOf(m.occurred_at)} — ${(m.body || '(no text)').replace(/\s+/g, ' ').slice(0, 150)}`;
      });
      blocks.push(`**${title}** · ${kind}\n${lines.join('\n')}`);
    }
    const totalLabel = rows.length >= 500 ? '500+' : String(rows.length);
    const head = `**${scope.label}** — ${totalLabel} ${rows.length === 1 ? 'message' : 'messages'} across ${groups.size} ${groups.size === 1 ? 'conversation' : 'conversations'}`;
    const more = groups.size > blocks.length ? `\n\n_Showing ${blocks.length} of ${groups.size} conversations._` : '';
    const answer = `${head}\n\n${blocks.join('\n\n')}${more}`;

    const shownMsgs = rows.slice(0, 10);
    const scopeEvidence: Evidence[] = shownMsgs.map((m, i) => ({
      document_id: m.thread_id,
      title: `${m.thread_title || m.subject || 'Conversation'} · ${m.direction === 'out' ? 'You' : (m.sender || 'them')} · ${timeOf(m.occurred_at)}`,
      connector: m.connector,
      kind: 'file' as const,
      snippet: (m.body || '').slice(0, 400),
      modified_at: (m.occurred_at ?? '').slice(0, 10),
      score: Math.max(0.01, 1 - i * 0.01),
      arm: 'index' as const,
    }));
    await appendTurn(input.tenantId, conversation.id, { role: 'user', content: q }).catch(() => {});
    await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: answer }, scopeEvidence).catch(() => {});
    return {
      question: q,
      mode: 'grounded',
      answer,
      key_points: [],
      evidence: scopeEvidence,
      facts: {
        sources_searched: conns ?? ['whatsapp', 'gmail'],
        files_considered: rows.length,
        images_considered: 0,
        took_ms: Date.now() - started,
      },
      model: { used: false, provider: null, model: null, note: 'messages in the requested window' },
      visual: { documents: [], timeline: [], sources: [], figures: [] },
      conversation_id: conversation.id,
    };
  }

  // ---- "what did I last send / what did they send me?" ----
  // These ask for ONE conversation and ONE direction, and the answer is the
  // message text. Keyword search is the wrong tool: it returns any message
  // mentioning the words, from any thread, in relevance order.
  const namesPerson = /\b(?:what did|did|has|from|to)\s+(?:he|she|they|[A-Z][a-z]{2,})\b/.test(q)
    || /\bother person\b/i.test(q)
    // "the whatsapp chat from veeru" asks for a conversation, not for an answer.
    // Without this the question never reached the chat path at all, so a contact
    // that existed perfectly well was reported as "nothing matching that".
    || /(?:chat|chats|conversation|conversations|thread|threads|messages?)\s+(?:with|from|of)\s+\S+/i.test(q)
    || /(?:with|from)\s+[A-Za-z]{3,}\s+(?:chat|chats|conversation|messages?)/i.test(q);
  const wantsLatest = /\b(last|latest|recent|recently)\b/i.test(q);
  const lookupIntent = (namesPerson || wantsLatest)
    && /\b(messag\w*|sent|send|said|say|text|reply|replied|chat|whatsapp|dm)\b/i.test(q);

  if (lookupIntent) {
    const look = await chatLookup(input.tenantId, q, { limit: 5 }).catch(() => null);
    if (look && look.messages.length) {
      const when = (iso: string | null): string => {
        const d = new Date(iso ?? '');
        return Number.isNaN(d.getTime())
          ? 'unknown time'
          : d.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
      };
      const heading = look.direction === 'out'
        ? `Your latest messages to **${look.thread_title}**`
        : look.direction === 'in'
          ? `The latest messages from **${look.thread_title}**`
          : `The latest messages in **${look.thread_title}**`;
      const shown = look.messages.slice(0, 4);
      const lines = shown.map((h, i) => {
        const who = h.direction === 'out' ? 'You' : (h.sender || look.thread_title);
        return `**${who}** · ${when(h.occurred_at)} [${i + 1}]\n> ${(h.body || '(no text)').replace(/\n+/g, ' ').trim()}`;
      });
      const answer = `${heading}\n\n${lines.join('\n\n')}`;
      const lookEvidence: Evidence[] = shown.map((h, i) => ({
        document_id: look.thread_id,
        title: `${h.direction === 'out' ? 'You' : (h.sender || look.thread_title)} · ${when(h.occurred_at)}`,
        connector: h.connector,
        kind: 'file' as const,
        snippet: (h.body || '').slice(0, 400),
        modified_at: (h.occurred_at ?? '').slice(0, 10),
        score: Math.max(0.01, 1 - i * 0.01),
        arm: 'index' as const,
      }));
      await appendTurn(input.tenantId, conversation.id, { role: 'user', content: q }).catch(() => {});
      await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: answer }, lookEvidence).catch(() => {});
      return {
        question: q,
        mode: 'grounded',
        answer,
        key_points: [],
        evidence: lookEvidence,
        facts: {
          sources_searched: [look.connector],
          files_considered: shown.length,
          images_considered: 0,
          took_ms: Date.now() - started,
        },
        model: { used: false, provider: null, model: null, note: 'quoted verbatim' },
        visual: { documents: [], timeline: [], sources: [], figures: [] },
        conversation_id: conversation.id,
      };
    }
  }

  // ---- chat and mail: answered from the messages themselves ----
  // The document pipeline only sees a message when it has an indexed document
  // behind it, so "what did Khetan say?" could return screenshots and a guess.
  // This path reads `messages` directly and answers from the actual text.
  // Intent is judged on the user's own words: the resolution hint appended to the
  // question names the channel a person was found on, which is not the user asking
  // about that channel.
  const intentText = input.q.replace(/The person meant by[^.]*\./gi, ' ').trim();

  // "Draft a follow-up email" names a channel but asks for writing, not searching.
  // Treating it as a chat lookup answered it with unrelated messages.
  const isCompose = /\b(draft|write|compose|prepare|pen|send|create|make)\b/i.test(intentText)
    && /\b(email|emails|mail|message|messages|reply|follow[- ]?up|letter|quotation|quote)\b/i.test(intentText)
    && !/\b(what did|what was|did we|have we|who said|show me the|search|find)\b/i.test(intentText);
  const wantsChat = !isCompose && /\b(whatsapp|whatsap|chat|chats|message|messages|messaged|messaging|msg|msgs|texted|dm|dms|email|emails|mail|inbox|thread|conversation)\b/i.test(intentText)
    && !/^(what is|what are|what's|who is|who are|explain|define|how does|how do|how to|difference between)\b/i.test(q.trim());
  const chatOnlyWa = /\b(whatsapp|whatsap|chat|chats|message|messages|msg|texted)\b/i.test(intentText)
    && !/\b(email|emails|mail|inbox)\b/i.test(intentText);
  const chatOnlyMail = /\b(email|emails|mail|inbox)\b/i.test(intentText)
    && !/\b(whatsapp|whatsap|chat|chats|message|messages)\b/i.test(intentText);
  const chatConnectors = chatOnlyWa ? ['whatsapp'] : chatOnlyMail ? ['gmail'] : null;
  const chatHits = wantsChat
    ? await searchMessages(input.tenantId, q, { connectors: chatConnectors, limit: 8 }).catch(() => [])
    : [];

  if (chatHits.length) {
    // A discussion question needs the exchange in order, not keyword hits.
    const wantsDiscussion = /\b(discuss|discussed|talking|talked|conversation|what happened|said about|mention(ed)?)\b/i.test(q);
    let used = chatHits;
    if (wantsDiscussion) {
      const threads = [...new Set(chatHits.map((h) => h.thread_id))].slice(0, 2);
      const windows = await Promise.all(
        threads.map((tid) =>
          threadWindow(input.tenantId, tid, chatHits.find((h) => h.thread_id === tid)?.occurred_at ?? null, 24)
            .catch(() => [] as ChatHit[]),
        ),
      );
      const convo = windows.flat().sort((a, b) => (a.occurred_at ?? '').localeCompare(b.occurred_at ?? ''));
      if (convo.length > 3) used = convo;
    }
    used = used.slice(0, 10);
    const chatEvidence: Evidence[] = used.map((h, i) => ({
      document_id: h.thread_id,
      title: chatLabel(h),
      connector: h.connector,
      kind: 'file' as const,
      snippet: (h.body || '').slice(0, 400),
      modified_at: (h.occurred_at ?? '').slice(0, 10),
      score: Math.max(0.01, 1 - i * 0.01),
      arm: 'index' as const,
    }));
    const passages = used.map((h, i) => `[${i + 1}] ${chatLabel(h)}\n${(h.body || '').slice(0, 700)}`);
    const where = chatOnlyWa ? 'WhatsApp messages' : chatOnlyMail ? 'emails' : 'messages and emails';
    const prior = history.length
      ? history.map((t) => `${t.role === 'user' ? 'Question' : 'Answer'}: ${t.content}`).join('\n') + '\n\n'
      : '';
    const prompt = `${prior}Question: ${q}\n\nMessages from the user's own ${where} (most relevant first):\n${passages.join('\n\n')}`;
    if (process.env.ASK_DEBUG === '1') {
      console.log('[ask-chat] hits=%d conn=%s q=%s', chatHits.length, chatConnectors ?? 'all', q.slice(0, 60));
    }
    const status = await llmStatus();
    let answer: string | null = null;
    let usedModel = false;
    if (status.available) {
      const out = input.onToken
        ? await completeStream({ system: CHAT_SYSTEM, user: prompt, maxTokens: 1200, temperature: 0.1 }, input.onToken)
        : await complete({ system: CHAT_SYSTEM, user: prompt, maxTokens: 1200, temperature: 0.1 });
      if (out) {
        answer = input.onToken ? out.text.trim() : normalizeAnswer(out.text);
        usedModel = true;
      }
    }
    if (!answer) {
      answer = used.slice(0, 3).map((h, i) => `${(h.body || '').slice(0, 220)} [${i + 1}]`).join('\n\n');
    }
    // A small model sometimes says "these messages do not cover it" while
    // looking straight at matching messages. When the hits are real, list them
    // instead of shipping a refusal: the subjects and senders are the answer.
    if (used.length && /do(?:es)? not cover|don'?t cover|no (?:direct )?messages|not mentioned|no information|cannot find|can'?t find/i.test(answer)) {
      const listed = used.slice(0, 6).map((h, i) => {
        const what = (h.subject || h.thread_title || 'message').trim();
        const who = h.sender || 'unknown sender';
        const when = (h.occurred_at ?? '').slice(0, 10);
        const gist = (h.body || '').replace(/\s+/g, ' ').slice(0, 140);
        return `- **${what}** — ${who}${when ? ', ' + when : ''} [${i + 1}]\n  ${gist}`;
      });
      answer = `These are the matching ${chatOnlyWa ? 'WhatsApp messages' : chatOnlyMail ? 'emails' : 'messages'} I found:\n\n${listed.join('\n')}`;
    }
    await appendTurn(input.tenantId, conversation.id, { role: 'user', content: q }).catch(() => {});
    await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: answer }, chatEvidence).catch(() => {});
    return {
      question: q,
      mode: 'grounded',
      answer,
      key_points: [],
      evidence: chatEvidence,
      facts: {
        sources_searched: chatConnectors ?? ['whatsapp', 'gmail'],
        files_considered: chatHits.length,
        images_considered: 0,
        took_ms: Date.now() - started,
      },
      model: { used: usedModel, provider: status.provider === 'none' ? null : status.provider, model: status.model, note: null },
      visual: { documents: [], timeline: [], sources: [], figures: [] },
      conversation_id: conversation.id,
    };
  }

  // A follow-up like "which of them is about a visa?" carries no content words,
  // so retrieval on the sentence alone finds nothing and the honest-looking
  // answer is "your files don't cover this" about a document that is right
  // there. Carry the previous question's terms into the SEARCH query only —
  // the model still sees the real question it was asked.
  const lastUserTurn = [...history].reverse().find((t) => t.role === 'user')?.content ?? '';
  const looksFollowUp = /\b(it|its|them|those|these|that|this|which of|the same|he|she|they|their)\b/i.test(q)
    && q.trim().split(/\s+/).length <= 14;
  const searchQ = looksFollowUp && lastUserTurn ? `${lastUserTurn} ${q}` : q;

  const { evidence, refused, searched } = await gatherEvidence({ ...input, q: searchQ });

  const files = evidence.filter((e) => e.kind === 'file');
  const media = evidence.filter((e) => e.kind !== 'file');
  const status = await llmStatus();
  const modelNote = status.available ? null : status.reason;

  const facts = {
    sources_searched: searched,
    files_considered: files.length,
    images_considered: media.length,
    took_ms: 0,
  };

  // ---- is there enough in the files? the engine's density gate decides ----
  // chunks for the file evidence, used for both the prompt and the key points
  const chunkMap = await documentChunks(input.tenantId, files.slice(0, 6).map((f) => f.document_id));

  // Relevance is decided by coverage, not by the engine's density score: a top-k
  // list always returns *something*, so "the files mention this" has to be measured.
  const scored = files.map((f) => {
    const text = (chunkMap.get(f.document_id) ?? []).join('\n') || f.snippet;
    return { f, cov: Math.max(coverage(f.title + ' ' + text, q), coverage(f.title, q)) };
  });
  const bestFileCoverage = scored.reduce((m, s) => Math.max(m, s.cov), 0);
  // A vault is a corpus a human curated: its notes exist to describe this business.
  // The encyclopedic bar exists to stop a 40,000-document blob pile answering "who
  // won the 2011 World Cup" from a stray sales row — that reasoning does not apply
  // to six notes someone wrote on purpose. So a note clearing the normal relevance
  // bar is evidence, whatever the question sounds like.
  const coversBody = (s: { f: { document_id: string; snippet: string }; cov: number }) =>
    ((chunkMap.get(s.f.document_id) ?? []).join(' ') || s.f.snippet).length > 80;
  const bestVaultCoverage = scored
    .filter((s) => s.f.connector === 'obsidian' && coversBody(s))
    .reduce((m, s) => Math.max(m, s.cov), 0);
  const vaultCovers = bestVaultCoverage >= RELEVANCE;
  // A general-knowledge question needs much stronger file coverage before it may
  // be answered from documents. At 0.60 a stray sales row was enough to "answer"
  // who won the 2011 Cricket World Cup, which is worse than not answering.
  const encyclopedic = /^(who|what|when|where|why|which|how)\b/i.test(q)
    && !/\b(my|our|file|files|document|documents|email|emails|mail|chat|chats|whatsapp|report|reports|invoice|contract|quotation|client|project|meeting|notes?)\b/i.test(q);
  const coverBar = encyclopedic ? 0.85 : RELEVANCE;
  // Coverage measures WORDING, not relevance: "what problem does SearchInk solve"
  // shares few tokens with a deck that says "challenges businesses face", so the
  // right document was discarded as uncovered and the model answered from its own
  // imagination. If the question names a document (two of its terms in the title),
  // that document is evidence whatever its lexical overlap.
  const titleTerms = [...new Set((q.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []))]
    .filter((w) => !['what', 'which', 'does', 'have', 'many', 'much', 'according', 'about', 'from', 'with', 'that', 'this', 'tell', 'explain', 'summarise', 'summarize'].includes(w));
  const titleHits = (t?: string | null): number => {
    const s = (t ?? '').toLowerCase();
    return titleTerms.reduce((n, w) => (s.includes(w) ? n + 1 : n), 0);
  };
  const namedDoc = scored.some((s) => titleHits(s.f.title) >= 2)
    // A distinctive name alone is enough: "how many sections does the SearchInk
    // deck have" is about that document even if "deck"/"sections" never appear in
    // its title.
    || scored.some((s) => {
      const title = (s.f.title ?? '').toLowerCase();
      return titleTerms.some((w) => w.length >= 9 && title.includes(w));
    });
  const hasFileEvidence = !refused && namedDoc
    || (!refused && bestFileCoverage >= coverBar && scored.some((s) => s.cov >= coverBar && ((chunkMap.get(s.f.document_id) ?? []).join(' ') || s.f.snippet).length > 80))
    || (!refused && vaultCovers);
  // A picture that merely looks similar is not evidence for a factual question.
  // The visual arm returns its nearest frames for ANY query, so treating every
  // match as evidence made the assistant answer "who won the 2011 World Cup"
  // out of a sales spreadsheet and a screenshot caption.
  const asksAboutMedia = /\b(photo|photos|image|images|picture|pictures|screenshot|screenshots|video|videos|clip|frames?|visual)\b/i.test(q);
  const hasMediaEvidence = media.length > 0 && (asksAboutMedia || hasFileEvidence);
  if (process.env.ASK_DEBUG === '1') {
    console.log('[ask] q=%s files=%d media=%d bestCov=%s hasFile=%s hasMedia=%s refused=%s',
      q.slice(0, 60), files.length, media.length, bestFileCoverage.toFixed(2), hasFileEvidence, hasMediaEvidence, refused);
  }
  // on-topic files first, so the answer is built from the documents that match
  if (hasFileEvidence) {
    evidence.sort((x, y) => {
      const cx = scored.find((s) => s.f.document_id === x.document_id)?.cov ?? 0;
      const cy = scored.find((s) => s.f.document_id === y.document_id)?.cov ?? 0;
      return cy - cx || y.score - x.score;
    });

    // Drop passages that are not about the question at all. Handing a small
    // model one long irrelevant document is how an email question comes back
    // answered from an automation workflow that merely contained the word
    // "Gmail" — the distractor has to be removed, not trusted to be ignored.
    // Media entries carry no coverage score and are always kept.
    //
    // Vault notes are the exception: they are resolved by title, alias, #tag or a
    // link from one of those, so their relevance is structural rather than lexical.
    // "What did we decide about the platform fee" shares two words with a note
    // called *Pricing Decision Q3*, and a 0.6 wording bar would throw it away.
    const covOf = (id: string) => scored.find((s) => s.f.document_id === id)?.cov;
    // A document the question NAMES is on topic by definition. Coverage counts
    // the question's words, so "details of the SearchInk pitchdeck, explained
    // visually" scores the deck low ("details", "visually" are not in it) and
    // dropped it from the very evidence that was fetched for it.
    const namedIds = new Set(
      (await docsNamedIn(input.tenantId, input.principals, q, 2).catch(() => [])).map((d) => d.id),
    );
    const onTopic = evidence.filter((e) => {
      if (namedIds.has(e.document_id)) return true;
      const c = covOf(e.document_id);
      if (e.connector === 'obsidian' && (vaultCovers || (c ?? 0) >= 0.35)) return true;
      return c === undefined || c >= RELEVANCE;
    });
    if (onTopic.length >= 2) {
      evidence.length = 0;
      evidence.push(...onTopic);
    }
  }

  // The documents the model reads must be the documents the answer cites. `files`
  // was captured before the relevance trim above, so trimming left the prompt
  // holding documents the citation list no longer named: the model quoted a vault
  // note that was never shown as a source, and the reader had no way to check it.
  files.length = 0;
  files.push(...evidence.filter((e) => e.kind === 'file'));
  media.length = 0;
  media.push(...evidence.filter((e) => e.kind !== 'file'));

  const key_points: AssistantAnswer['key_points'] = [];
  for (const f of files.slice(0, 4)) {
    const text = (chunkMap.get(f.document_id) ?? []).join('\n') || f.snippet;
    const best = bestSentences(text, q, 1)[0];
    if (best) key_points.push({ title: f.title, point: best, document_id: f.document_id });
  }
  for (const m of media.slice(0, 2)) {
    key_points.push({ title: m.title, point: m.snippet, document_id: m.document_id });
  }

  // Both sides are stored: the answer is what the next question refers to.
  await appendTurn(input.tenantId, conversation.id, { role: 'user', content: q }).catch(() => {});

  const base = {
    question: q, key_points, evidence, facts, visual: buildVisual(evidence),
    model: { used: false, provider: status.provider === 'none' ? null : status.provider, model: status.model, note: modelNote },
  };

  // ---- grounded path ----
  if (hasFileEvidence || hasMediaEvidence) {
    if (status.available) {
      // A 3B model loses the question inside five 1,800-character passages of
      // marketing mail — it then answers about whichever block it latched onto.
      // Fewer, shorter passages keep the question dominant; the full document is
      // still one click away in the UI.
      const passageChars = Math.max(400, Number(process.env.ASK_PASSAGE_CHARS ?? 1200) || 1200);
      const passageCount = Math.max(2, Number(process.env.ASK_PASSAGES ?? 5) || 5);
      const passages = files.slice(0, passageCount).map((f, i) => {
        const text = bestChunkText(chunkMap.get(f.document_id) ?? [], q, passageChars) || f.snippet;
        return `[${i + 1}] ${f.title} (${f.connector}${f.modified_at ? `, ${f.modified_at}` : ''})\n${text}`;
      });
      const mediaLines = media.map((m, i) => `[M${i + 1}] ${m.title} - ${m.snippet} (matched by appearance)`);
      const prior = history.length
        ? history.map((t) => `${t.role === 'user' ? 'Question' : 'Answer'}: ${t.content}`).join('\n') + '\n\n'
        : '';
      const prompt = prior
        ? `Conversation so far:\n${prior}New question: ${q}\n\nPassages from the user's files:\n${passages.join('\n\n')}`
        : `Question: ${q}\n\nPassages from the user's files:\n${passages.join('\n\n')}`
        + (mediaLines.length ? `\n\nImages/videos matching by appearance:\n${mediaLines.join('\n')}` : '');
      if (process.env.ASK_DEBUG === '1') {
        console.log('[ask-debug] evidence=%d prompt=%s', evidence.length, prompt.slice(0, 900).replace(/\n/g, ' | '));
      }
      const out = input.onToken
        ? await completeStream(
            { system: GROUNDED_SYSTEM, user: prompt, maxTokens: 1200, temperature: 0 },
            input.onToken,
          )
        : await complete({
            system: GROUNDED_SYSTEM, user: prompt, maxTokens: 1200, temperature: 0,
          });
      if (out) {
        facts.took_ms = Date.now() - started;
        // A streamed answer has already been read by the user, so post-processing
        // it at the end would rewrite text they just watched arrive.
        let answer = input.onToken ? out.text.trim() : normalizeAnswer(out.text);

        // A small model returns its stock refusal while looking straight at
        // passages that DO cover the question — observed as "None of these
        // passages mention SearchInk" over the SearchInk pitch deck. When the
        // evidence covers the question, extract from it instead of refusing.
        const refusedByModel = /your files don'?t cover this|do(?:es)? not cover|none of (?:these|the) passages|no information (?:about|on)|not mention(?:ed|s)? (?:in )?(?:any|the) (?:of the )?passages/i.test(answer);
        if (refusedByModel && (bestFileCoverage >= RELEVANCE || namedDoc)) {
          // Prefer the document the question NAMES — the top-scoring hit is often
          // a screenshot of the same thing.
          const top = scored.slice()
            .sort((a, b) => (titleHits(b.f.title) - titleHits(a.f.title)) || (b.cov - a.cov))
            .slice(0, 2);
          const parts: string[] = [];
          top.forEach((s, i) => {
            const text = bestChunkText(chunkMap.get(s.f.document_id) ?? [], q, 2000) || s.f.snippet;
            const picked = bestSentences(text, q, 3);
            if (picked.length) parts.push(picked.join(' ') + ` [${i + 1}]`);
          });
          if (parts.length) {
            const topTitle = top[0]?.f.title ?? 'your files';
            answer = `Here is what **${topTitle}** says:\n\n${parts.join('\n\n')}`;
          }
        }

        // The files do not cover this question. Users are not asking us to refuse;
        // they are asking a question the workspace happens to be silent about. Answer
        // from general knowledge, clearly labelled, instead of quoting passages that
        // merely share words with the question.
        if (refusedByModel) {
          const general = input.onToken
            ? await completeStream({ system: GENERAL_SYSTEM, user: q, maxTokens: 900, temperature: 0.4 }, input.onToken)
            : await complete({ system: GENERAL_SYSTEM, user: q, maxTokens: 900, temperature: 0.4 });
          if (general) {
            facts.took_ms = Date.now() - started;
            await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: general.text }).catch(() => {});
            return {
              ...base, mode: 'general', answer: general.text, evidence: [], key_points: [],
              conversation_id: conversation.id,
              model: { used: true, provider: general.provider, model: general.model,
                       note: 'answered from general knowledge - not from your files' },
            };
          }
        }

        await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: answer }, evidence).catch(() => {});
        return { ...base, mode: 'grounded', answer, conversation_id: conversation.id,
                 model: { used: true, provider: out.provider, model: out.model, note: null } };
      }
    }
    // no model: verbatim sentences, cited - still useful, never invented
    const body: string[] = [];
    const onTopic = files.filter((f) => (scored.find((s) => s.f.document_id === f.document_id)?.cov ?? 0) >= RELEVANCE);
    (onTopic.length ? onTopic : files).slice(0, 3).forEach((f, i) => {
      const text = bestChunkText(chunkMap.get(f.document_id) ?? [], q, 2000) || f.snippet;
      const picked = bestSentences(text, q, 2);
      if (picked.length) body.push(picked.join(' ') + ` [${i + 1}]`);
    });
    media.slice(0, 2).forEach((m) => body.push(`${m.snippet} — ${m.title}`));
    facts.took_ms = Date.now() - started;
    const extractive = body.join('\n\n') || 'These files matched, but no passage answers the question directly.';
    await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: extractive }, evidence).catch(() => {});
    return { ...base, mode: 'grounded_extractive', answer: extractive, conversation_id: conversation.id };
  }

  // A chat/mail question with no matching messages must say so. Answering it
  // from general knowledge is how "what did Vishwas and Khetan discuss" became
  // a confident invention about a project delay that appears nowhere.
  if (wantsChat && !hasFileEvidence && !hasMediaEvidence) {
    const where = chatOnlyWa ? 'WhatsApp messages' : chatOnlyMail ? 'emails' : 'WhatsApp messages or emails';
    // "found nothing" is useless on its own. If the question named a person,
    // say which contacts do exist, and why a name might not match: most WhatsApp
    // threads are stored under the contact's number, not their name.
    const contacts = await contactNames(
      input.tenantId, 6, chatOnlyWa ? 'whatsapp' : chatOnlyMail ? 'gmail' : null,
    ).catch(() => []);
    const known = contacts.length
      ? ' Contacts I can see: ' + contacts.join(', ') + '.'
      : '';
    const answer = `I looked through your ${where} and found nothing matching that.${known} `
      + 'Most threads are stored under phone numbers, so a name only matches once that contact is saved on the phone.';
    facts.took_ms = Date.now() - started;
    await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: answer }).catch(() => {});
    return { ...base, mode: 'grounded_extractive', answer, evidence: [], conversation_id: conversation.id };
  }

  // ---- nothing relevant in the files ---- 
  if (status.available) {
    const prior = history
      .slice(-6)
      .map((t) => `${t.role === 'user' ? 'User' : 'Assistant'}: ${t.content}`)
      .join('\n');
    const prompt = (prior ? `Conversation so far:\n${prior}\n\n` : '') + q;
    const out = input.onToken
      ? await completeStream(
          { system: GENERAL_SYSTEM, user: prompt, maxTokens: 900, temperature: 0.4 },
          input.onToken,
        )
      : await complete({ system: GENERAL_SYSTEM, user: prompt, maxTokens: 900, temperature: 0.4 });
    if (out) {
      facts.took_ms = Date.now() - started;
      await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: out.text }).catch(() => {});
      return { ...base, mode: 'general', answer: out.text, evidence: [], key_points: [], conversation_id: conversation.id,
               model: { used: true, provider: out.provider, model: out.model, note: 'answered from general knowledge - not from your files' } };
    }
  }
  facts.took_ms = Date.now() - started;
  const noModel = 'Your files do not cover this, and no language model is configured, so there is nothing to answer it with. '
    + 'Configure one (LLM_PROVIDER=ollama with Ollama running, or a provider key / gateway) and I can answer questions like this from general knowledge.';
  await appendTurn(input.tenantId, conversation.id, { role: 'assistant', content: noModel }).catch(() => {});
  return { ...base, mode: 'no_model', answer: noModel, conversation_id: conversation.id };
}

export interface DocumentSummary {
  document_id: string;
  title: string;
  kind: 'file' | 'image' | 'video';
  summary: string;
  key_points: string[];
  facts: string[];
  related: Array<{ document_id: string; title: string; kind: string }>;
  model: { used: boolean; provider: string | null; note: string | null };
}

/** "Understand this file": what it is, what it says, and what sits next to it. */
export async function summarizeDocument(input: { tenantId: string; documentId: string }): Promise<DocumentSummary | null> {
  const doc = await queryAs<{ title: string; path: string | null; connector: string; mime_type: string | null; modified_at: string | null; size_note: string | null }>(
    input.tenantId,
    `SELECT title, path, connector, mime_type, to_char(updated_at, 'YYYY-MM-DD') AS modified_at, NULL::text AS size_note
       FROM documents WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.documentId],
  );
  if (!doc.rows.length) return null;
  const d = doc.rows[0]!;

  const media = await queryAs<{ kind: string; width: number | null; height: number | null; duration_s: number | null; camera: string | null; taken_at: string | null; gps: string | null; file_bytes: string | null }>(
    input.tenantId,
    `SELECT kind, width, height, duration_s, camera, to_char(taken_at, 'YYYY-MM-DD HH24:MI') AS taken_at, gps, file_bytes::text
       FROM media_items WHERE tenant_id = $1 AND document_id = $2`,
    [input.tenantId, input.documentId],
  );

  // ---- media: describe what it is from real metadata ----
  if (media.rows.length) {
    const m = media.rows[0]!;
    const facts = [
      m.kind === 'video' ? 'Video' : 'Image',
      m.width && m.height ? `${m.width}×${m.height}` : null,
      m.duration_s ? `${Math.round(m.duration_s)}s long` : null,
      m.file_bytes ? `${(Number(m.file_bytes) / 1024 / 1024).toFixed(1)} MB` : null,
      m.camera ? `taken with ${m.camera}` : null,
      m.taken_at ? `taken ${m.taken_at}` : null,
      m.gps ? `location ${m.gps}` : null,
      d.path ? String(d.path).split('/').slice(0, -1).join('/') || null : null,
    ].filter(Boolean) as string[];
    return {
      document_id: input.documentId, title: d.title, kind: m.kind === 'video' ? 'video' : 'image',
      summary: m.kind === 'video'
        ? `A ${Math.round(m.duration_s ?? 0)}-second video${m.width ? ` (${m.width}×${m.height})` : ''} from your ${d.connector.replace('local-', '')} folder. It is searchable by what it shows as well as by its name.`
        : `An image${m.width ? ` (${m.width}×${m.height})` : ''} from your ${d.connector.replace('local-', '')} folder. It is searchable by what it shows as well as by its name.`,
      key_points: [], facts, related: [], model: { used: false, provider: null, note: null },
    };
  }

  // ---- documents: extractive summary, or a written one when a model exists ----
  const chunks = await documentChunks(input.tenantId, [input.documentId]);
  const text = (chunks.get(input.documentId) ?? []).join('\n');
  const status = await llmStatus();

  const facts = [
    d.mime_type ?? 'file',
    d.modified_at ? `modified ${d.modified_at}` : null,
    text ? `${text.split(/\s+/).length} words indexed` : null,
    d.path ?? null,
  ].filter(Boolean) as string[];

  let summary = '';
  let used = false;
  let provider: string | null = null;
  if (status.available && text.trim()) {
    const out = await complete({
      system: 'Summarise the document for its owner in 3-5 sentences of plain language: what it is, what it covers, and anything notable (numbers, dates, obligations). No preamble, no headings. If the text is too thin to summarise, say so.',
      user: text.slice(0, 6000),
      maxTokens: 400,
    });
    if (out) { summary = out.text; used = true; provider = out.provider; }
  }
  if (!summary) {
    const points = bestSentences(text, d.title.replace(/[-_]/g, ' '), 4);
    summary = points.length
      ? points.join(' ')
      : text ? text.slice(0, 400) : 'No text was extracted from this file.';
  }

  const keyPoints = bestSentences(text, d.title.replace(/[-_]/g, ' '), 5).slice(0, 5);

  const related = (await queryAs<{ id: string; title: string; mime_type: string | null }>(
    input.tenantId,
    `SELECT d2.id::text AS id, d2.title, d2.mime_type
       FROM chunks c1
       JOIN chunks c2 ON c2.document_id <> c1.document_id AND c2.tenant_id = c1.tenant_id
       JOIN documents d2 ON d2.id = c2.document_id
      WHERE c1.tenant_id = $1 AND c1.document_id = $2 AND d2.status = 'indexed'
        AND c2.tsv @@ to_tsquery('english', $3)
      GROUP BY d2.id, d2.title, d2.mime_type
      ORDER BY count(*) DESC LIMIT 5`,
    [input.tenantId, input.documentId, d.title.replace(/[^A-Za-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 3).slice(0, 4).join(' | ') || 'document'],
  ).catch(() => ({ rows: [] as Array<{ id: string; title: string; mime_type: string | null }> }))).rows;

  return {
    document_id: input.documentId, title: d.title, kind: 'file',
    summary, key_points: keyPoints, facts,
    related: related.map((r) => ({ document_id: r.id, title: r.title, kind: (r.mime_type ?? '').startsWith('image/') ? 'image' : (r.mime_type ?? '').startsWith('video/') ? 'video' : 'file' })),
    model: { used, provider, note: status.available ? null : status.reason },
  };
}
