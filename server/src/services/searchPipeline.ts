/**
 * The search pipeline.
 *
 * query -> candidate retrieval -> fusion -> PORTED RERANKER -> density gate
 *       -> extractive assembly (or document rows) -> typed response
 *
 * The reranker is the ported scorer (scoring.ts). The gate is the ported
 * density floor. The answer, when there is one, is assembled by copying
 * sentences out of real documents (evidence.ts). Nothing here generates text.
 *
 * Retrieval arms: the lexical arm is live. The vector arm (task 1.3) slots into
 * `arms` once embeddings exist; fusion (task 1.4) is already wired for more
 * than one arm, so adding it changes nothing else.
 */
import { queryAs } from '../db.js';
import { graphMatches } from './graphSearch.js';
import { assemble, evidenceFor, type Citation } from './evidence.js';
import { embedTexts } from './embeddings.js';
import { reciprocalRankFusion, type RankedArm } from './fusion.js';
import { basenameOf, classify, matchesBasename, type Intent } from './intent.js';
import { MIN_DENSITY as FLOOR, density, isNoMatch, rank, words, type ScoreDoc } from './scoring.js';

/**
 * The access predicate (plan task 2.5).
 *
 * Inlined in BOTH retrieval arms rather than applied to the results afterwards.
 * A document the caller cannot read must never leave Postgres: anything that
 * returns rows first and filters second can be logged, counted, cached or
 * streamed by whichever layer forgets to filter.
 *
 * $4 is the caller's principal set (task 2.3). Fail closed: a document with no
 * matching acl_entries row is simply absent, so the default for an unclassified
 * document is invisible rather than public.
 */
/**
 * The read/write/admin gate, as a SQL fragment.
 *
 * `principalParam` is the placeholder position holding the caller's
 * principals: the lexical arm still passes its vector at $3, while the
 * vector arm dropped that parameter once distances were moved into memory,
 * so its principals sit at $3 instead of $4. Taking the index as an
 * argument keeps both arms honest instead of one silently reading the
 * wrong parameter.
 */
function aclPredicate(principalParam = 4): string {
  return `AND EXISTS (
           SELECT 1 FROM acl_entries a
            WHERE a.document_id = d.id
              AND a.tenant_id = d.tenant_id
              AND a.permission IN ('read', 'write', 'admin')
              AND a.principal = ANY($${principalParam}::text[])
         )`;
}

export interface SearchParams {
  tenantId: string;
  q: string;
  limit: number;
  sources: string[] | null;
  /**
   * Department scope: a top-level path segment ('Operations', 'Sales', ...).
   * Filters documents by path prefix - the same dimension the dashboard's
   * department picker shows, so the count the user clicks matches what appears.
   */
  department?: string | null;
  /**
   * Source-class filter for the UI: 'local' (everything not Drive) or 'drive'.
   * Null means no filter. Applied in SQL so a Drive search never even reads
   * local rows.
   */
  sourceKind?: 'local' | 'drive' | null;
  /**
   * Skip the density gate.
   *
   * The gate answers "is there enough evidence here to answer at all", which is a
   * question about a whole query, judged against the whole corpus. A single-source
   * recall arm (the vault) is a stage *inside* a larger answer, and its corpus may
   * be six notes — the floor calibrated for forty thousand documents refuses it
   * outright. The caller already decides relevance, so the arm must return what it
   * found rather than refuse on the caller's behalf.
   */
  bypassDensityGate?: boolean;
  /**
   * The caller's principal set (task 2.3). Required, not optional: an optional
   * permission parameter is one a future caller can forget, and forgetting it
   * here fails OPEN.
   */
  principals: string[];
}

export interface SearchHit {
  document_id: string;
  /** Present only on graph-arm hits: the concepts that connect this file to the query. */
  why?: string;
  /** Present when the file is an image/video: what it is and how big it is. */
  media?: { kind: string; width: number | null; height: number | null; duration_s: number | null; similarity?: number };
  title: string;
  source: string;
  path_segments: string[];
  /** Content hash — used to collapse the same file stored in two folders. */
  content_hash?: string | null;
  snippet: string;
  modified_at: string;
  permission_level: string | null;
  score: number;
  coverage: number;
  /** Coarse document type (invoice / report / code / photo ...), from metadata extraction. */
  doc_kind?: string | null;
  /** Detected text language (en / es / de / hi ...), when there was enough text to tell. */
  language?: string | null;
  word_count?: number | null;
  page_count?: number | null;
  /** Stated author, only when the document labelled one ("Author: ..."). Never guessed. */
  author?: string | null;
  /**
   * For message hits (WhatsApp / email): the conversation this message belongs to.
   * Without it the UI can show a message but cannot open the thread it came from.
   */
  thread_id?: string | null;
}

export interface SearchResponse {
  refused: boolean;
  reason: string | null;
  intent: Intent;
  hits: SearchHit[];
  citations: Citation[];
  /** Verbatim sentences, present only when the intent is 'answer'. */
  answer: { text: string; document_id: string; title: string }[];
  diagnostics: {
    candidates: number;
    ranked: number;
    arms: string[];
    /** Document ids each arm returned, best first - makes 1.3 checkable. */
    arm_hits: Record<string, string[]>;
    density: number;
    floor: number;
    took_ms: number;

  };
}

interface CandidateRow {
  id: string;
  title: string;
  connector: string;
  path: string | null;
  content_hash: string | null;
  updated_at: Date;
  body: string[];
  pass: (string | null)[];
  snip: string | null;
  lexical_rank: number;
  doc_kind: string | null;
  language: string | null;
  word_count: number | null;
  page_count: number | null;
  author: string | null;
  /** The query matched the document's title, not just its body. */
  title_hit?: boolean;
}

/**
 * Lexical arm: Postgres full-text. Precise on identifiers, blind to paraphrase.
 *
 * Terms are OR-ed, not AND-ed. plainto_tsquery ANDs its terms, which makes the
 * arm reject any multi-word query outright ("price of tea in china" matches
 * nothing) and hands the density gate an empty candidate set - so the gate
 * never runs and refusals come from the wrong layer. A retrieval arm's job is
 * RECALL; precision is the reranker's job and refusal is the gate's.
 */
function orTsQuery(q: string): string | null {
  const terms = words(q)
    .map((t) => t.replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);
  if (!terms.length) return null;
  // to_tsquery accepts 'a | b | c'; every term is already alphanumeric-only,
  // so nothing user-supplied reaches the parser as syntax.
  return terms.join(' | ');
}

async function lexicalArm(
  tenantId: string,
  q: string,
  sources: string[] | null,
  principals: string[],
  department: string | null = null,
  sourceKind: 'local' | 'drive' | null = null,
): Promise<{ ids: string[]; rows: Map<string, CandidateRow> }> {
  const tsq = orTsQuery(q);
  if (!tsq) return { ids: [], rows: new Map() };

  const res = await queryAs<CandidateRow>(
    tenantId,
    `SELECT d.id,
            d.title,
            d.connector,
            d.path,
            d.content_hash,
            d.updated_at,
            d.doc_kind,
            d.language,
            d.word_count,
            d.page_count,
            d.author,
            array_agg(c.text ORDER BY c.ordinal)                            AS body,
            array_agg(DISTINCT c.label) FILTER (WHERE c.label IS NOT NULL)   AS pass,
            (array_agg(c.text ORDER BY c.ordinal))[1]                        AS snip,
            GREATEST(
              MIN(ts_rank_cd(c.tsv, to_tsquery('english', $3))),
              CASE WHEN d.title_tsv @@ to_tsquery('english', $3) THEN 0.35 ELSE 0 END
            )                                                                AS lexical_rank,
            (d.title_tsv @@ to_tsquery('english', $3))                       AS title_hit
       FROM documents d
       JOIN chunks c ON c.document_id = d.id
      WHERE d.tenant_id = $1
        AND d.status = 'indexed'
        AND ($2::text[] IS NULL OR d.connector = ANY($2::text[]))
        AND ($5::text IS NULL
             OR d.path LIKE $5::text || '%'
             OR EXISTS (SELECT 1 FROM departments dep
                         WHERE dep.tenant_id = d.tenant_id AND dep.id = d.department_id
                           AND dep.slug = regexp_replace(lower($5::text), '/$', '')))
        AND ($6::text IS NULL OR ($6 = 'drive' AND d.connector IN ('gdrive','google-drive'))
                            OR ($6 = 'local' AND d.connector NOT IN ('gdrive','google-drive')))
        AND (c.tsv @@ to_tsquery('english', $3) OR d.title_tsv @@ to_tsquery('english', $3))
        ${aclPredicate(4)}
      GROUP BY d.id, d.title, d.connector, d.path, d.updated_at
      ORDER BY lexical_rank DESC
      LIMIT 300`,
    [tenantId, sources, tsq, principals, department ? department.replace(/[%_]/g, '') + '/' : null, sourceKind],
  );

  const rows = new Map<string, CandidateRow>();
  const ids: string[] = [];
  for (const r of res.rows) {
    rows.set(r.id, r);
    ids.push(r.id);
  }
  return { ids, rows };
}

/**
 * Conversation arm: messages that match, retrieved on their own terms.
 *
 * Messages could not be found through the document arms, and the reason is
 * structural rather than a tuning problem. Those arms rank every indexed
 * document against each other before the reranker sees anything, and a corpus
 * of a thousand reports and spreadsheets will always fill that shortlist - a
 * one-line message cannot out-rank a fifty-page report on term frequency, so
 * mail and chat were unreachable however exactly they matched. Length
 * normalising the shared ranking only promoted many small files instead.
 *
 * So conversation gets its own arm. It searches the full-text index built over
 * message bodies and returns message documents directly, which guarantees a
 * matching message is a candidate. Ranking against the files still happens
 * afterwards; what changes is that messages now get to compete at all.
 *
 * Messages carry a document_id into the normal document tables, so a hit from
 * here flows through the existing reranker, permission filter and row builder
 * with no special casing downstream.
 */
async function conversationArm(
  tenantId: string,
  q: string,
  sources: string[] | null,
  principals: string[],
): Promise<{ ids: string[]; rows: Map<string, CandidateRow> }> {
  const tsq = orTsQuery(q);
  if (!tsq) return { ids: [], rows: new Map() };

  // Chat titles are the commonest way to name a conversation ("the Khetan chat")
  // and they live on the THREAD, not the message. Resolving them here keeps the
  // message query on its GIN index: a tsvector spanning both tables cannot use
  // any index, so computing it inline scanned all 39k messages and took 4.6s.
  const terms = q.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3).slice(0, 8);
  const threadIds = terms.length
    ? await queryAs<{ id: string }>(
        tenantId,
        `SELECT t.id::text AS id FROM message_threads t
          WHERE t.tenant_id = $1
            AND ($2::text[] IS NULL OR t.connector = ANY($2::text[]))
            AND t.title ILIKE ANY($3::text[])
          LIMIT 200`,
        [tenantId, sources, terms.map((t) => `%${t}%`)],
      ).then((r) => r.rows.map((x) => x.id)).catch(() => [] as string[])
    : [];

  const res = await queryAs<CandidateRow>(
    tenantId,
    `SELECT d.id,
            d.title,
            d.connector,
            d.path,
            d.content_hash,
            d.updated_at,
            d.doc_kind,
            d.language,
            d.word_count,
            d.page_count,
            d.author,
            array_agg(c.text ORDER BY c.ordinal)                            AS body,
            array_agg(DISTINCT c.label) FILTER (WHERE c.label IS NOT NULL)   AS pass,
            (array_agg(c.text ORDER BY c.ordinal))[1]                        AS snip,
            MAX(m.occurred_at)                                                AS lexical_rank
       FROM messages m
       JOIN documents d ON d.id = m.document_id AND d.tenant_id = m.tenant_id
       JOIN chunks c ON c.document_id = d.id AND c.tenant_id = d.tenant_id
      WHERE m.tenant_id = $1
        AND d.status = 'indexed'
        AND ($2::text[] IS NULL OR d.connector = ANY($2::text[]))
        -- The PEOPLE have to be searchable. "What did Vishwas say?" is the most
        -- natural chat question there is, so the sender is part of the indexed
        -- expression (messages_fts_people) rather than the body alone.
        AND (
          to_tsvector('english',
                coalesce(m.subject, '') || ' ' || coalesce(m.body_text, '') || ' ' ||
                coalesce(m.sender_name, '') || ' ' || coalesce(m.sender_address, ''))
              @@ to_tsquery('english', $3)
           OR m.thread_id = ANY($4::uuid[])
        )
        ${aclPredicate(5)}
      GROUP BY d.id, d.title, d.connector, d.path, d.updated_at,
               d.doc_kind, d.language, d.word_count, d.page_count, d.author
      ORDER BY lexical_rank DESC NULLS LAST
      LIMIT 80`,
    [tenantId, sources, tsq, threadIds, principals],
  );

  const rows = new Map<string, CandidateRow>();
  const ids: string[] = [];
  for (const r of res.rows) {
    rows.set(r.id, r);
    ids.push(r.id);
  }
  return { ids, rows };
}

/**
 * Vector arm: pgvector nearest neighbours over chunk embeddings.
 *
 * The mirror image of the lexical arm. It finds a document about turnaround
 * times even when the query never uses those words, and it is unreliable on
 * arbitrary strings like RFQ-2291 - which is exactly why both arms exist and
 * why task 1.4 fuses them.
 *
 * Returns nothing (rather than throwing) when no embeddings exist yet, so the
 * pipeline degrades to lexical-only instead of failing.
 */
async function vectorArm(
  tenantId: string,
  q: string,
  sources: string[] | null,
  principals: string[],
  department: string | null = null,
  sourceKind: 'local' | 'drive' | null = null,
): Promise<{ ids: string[]; rows: Map<string, CandidateRow> }> {
  const empty = { ids: [] as string[], rows: new Map<string, CandidateRow>() };

  const haveAny = await queryAs<{ n: string }>(
    tenantId,
    `SELECT count(*)::text AS n FROM chunks WHERE tenant_id = $1 AND embedding IS NOT NULL`,
    [tenantId],
  );
  if (haveAny.rows[0]!.n === '0') return empty;

  const [qv] = await embedTexts([q]);
  if (!qv) return empty;
  const lit = `[${qv.join(',')}]`;

  // Two-phase retrieval. The original single query grouped and aggregated every
  // chunk of every matching document before sorting, which forces a distance
  // calculation across all ~20k chunks - the HNSW index cannot serve an
  // ORDER BY that sits above a GROUP BY, so it was a sequential scan and cost
  // ~4 seconds on every search.
  //
  // Phase 1 asks the index what the nearest chunks are (a plain ORDER BY
  // over a LIMIT, exactly the shape an ANN index exists for) and only then
  // does phase 2 join to documents and apply the ACL/connector/department
  // filters over a few hundred rows instead of twenty thousand.
  const nearRows = await queryAs<{ document_id: string; dist: number }>(
    tenantId,
    `SELECT document_id, (embedding <=> $2::vector) AS dist
       FROM chunks
      WHERE tenant_id = $1
        AND embedding IS NOT NULL
      ORDER BY dist
      LIMIT $3`,
    [tenantId, lit, 1500],
  );

  // Phase 1 already told us every candidate chunk's distance, so document
  // ranking happens here in memory instead of asking Postgres to recompute
  // cosine distance across thousands of chunk rows (that recompute was 4s).
  const bestDist = new Map<string, number>();
  for (const r of nearRows.rows) {
    const prev = bestDist.get(r.document_id);
    if (prev === undefined || r.dist < prev) bestDist.set(r.document_id, r.dist);
  }
  const rankedIds = [...bestDist.entries()]
    .sort((a, b) => a[1] - b[1])
    .slice(0, 200)
    .map(([id]) => id);
  const nearIds = rankedIds;
  if (nearIds.length === 0) return { ids: [], rows: new Map<string, CandidateRow>() };

  const res = await queryAs<CandidateRow>(
    tenantId,
    `SELECT d.id,
            d.title,
            d.connector,
            d.path,
            d.content_hash,
            d.updated_at,
            d.doc_kind,
            d.language,
            d.word_count,
            d.page_count,
            d.author,
            -- Neither body nor snippet is aggregated here. Over 200 candidate
            -- documents that is thousands of chunk rows and megabytes of text,
            -- while only ~40 documents reach the reranker. Both fields are
            -- backfilled for the surviving ids in runSearch(), which took this
            -- query from ~4s to ~1s.
            NULL::text[]                                                     AS body,
            array_agg(DISTINCT c.label) FILTER (WHERE c.label IS NOT NULL)   AS pass,
            NULL::text                                                       AS snip,
            NULL::double precision                                            AS lexical_rank
       FROM documents d
       JOIN chunks c ON c.document_id = d.id
      WHERE d.tenant_id = $1
        AND d.status = 'indexed'
        AND c.embedding IS NOT NULL
        AND d.id = ANY($4::uuid[])
        AND ($2::text[] IS NULL OR d.connector = ANY($2::text[]))
        AND ($5::text IS NULL
             OR d.path LIKE $5::text || '%'
             OR EXISTS (SELECT 1 FROM departments dep
                         WHERE dep.tenant_id = d.tenant_id AND dep.id = d.department_id
                           AND dep.slug = regexp_replace(lower($5::text), '/$', '')))
        AND ($6::text IS NULL OR ($6 = 'drive' AND d.connector IN ('gdrive','google-drive'))
                            OR ($6 = 'local' AND d.connector NOT IN ('gdrive','google-drive')))
        ${aclPredicate(3)}
      GROUP BY d.id, d.title, d.connector, d.path, d.updated_at,
               d.content_hash, d.doc_kind, d.language, d.word_count, d.page_count, d.author`,
    // No vector parameter: distances were computed in phase 1, so $3 is the
    // caller's principals (the predicate is built with aclPredicate(3)).
    // Putting candidate ids where the ACL expected principals once made the
    // filter compare identities against UUIDs and return nothing.
    [tenantId, sources, principals, nearIds,
     department ? department.replace(/[%_]/g, '') + '/' : null, sourceKind],
  );
  // Order the survivors by the phase-1 distance we already computed, so the
  // database never has to score them again. Rows the ACL rejected simply do
  // not appear, which keeps the result order a prefix of the ranked list.
  res.rows.sort((a, b) => (bestDist.get(a.id) ?? Infinity) - (bestDist.get(b.id) ?? Infinity));

  const rows = new Map<string, CandidateRow>();
  const ids: string[] = [];
  for (const r of res.rows) {
    rows.set(r.id, r);
    ids.push(r.id);
  }
  return { ids, rows };
}

/** Every basename in the corpus, for the name resolver (ported fileQuery). */
async function corpusBasenames(tenantId: string, principals: string[]): Promise<string[]> {
  const res = await queryAs<{ path: string | null; title: string }>(
    tenantId,
    `SELECT d.path, d.title FROM documents d
      WHERE d.tenant_id = $1 AND d.status = 'indexed'
        AND EXISTS (SELECT 1 FROM acl_entries a
                     WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id
                       AND a.permission IN ('read','write','admin')
                       AND a.principal = ANY($2::text[]))`,
    [tenantId, principals],
  );
  return res.rows.map((r) => basenameOf(r.path) || r.title);
}

export async function runSearch(p: SearchParams): Promise<SearchResponse> {
  const started = process.hrtime.bigint();
  const finish = (r: Omit<SearchResponse, 'diagnostics'> & { diagnostics: Partial<SearchResponse['diagnostics']> }): SearchResponse => ({
    ...r,
    diagnostics: {
      candidates: 0,
      ranked: 0,
      arms: [],
      arm_hits: {},
      density: 0,
      floor: 0,
      took_ms: Math.round(Number(process.hrtime.bigint() - started) / 1e6),
      ...r.diagnostics,
    },
  });

  const empty = (reason: string, intent: Intent): SearchResponse =>
    finish({ refused: true, reason, intent, hits: [], citations: [], answer: [], diagnostics: {} });

  // ---- retrieval arms (task 1.3): vector || lexical, run together
  const [lex, vec, conv] = await Promise.all([
    lexicalArm(p.tenantId, p.q, p.sources, p.principals, p.department ?? null, p.sourceKind ?? null),
    vectorArm(p.tenantId, p.q, p.sources, p.principals, p.department ?? null, p.sourceKind ?? null),
    // Conversation is a separate arm precisely so it cannot be crowded out;
    // see conversationArm for why the shared ranking could not work.
    conversationArm(p.tenantId, p.q, p.sources, p.principals),
  ]);

  // Graph arm: an extracted knowledge graph reaches a document through the concept
  // it was filed under, which no lexical or vector arm can do — "what did we decide
  // about pricing" never appears as those words in a note called *Pricing Decision*.
  // It contributes ids only; rows are fetched below like any other arm.
  let graph = { ids: [] as string[], rows: new Map<string, CandidateRow>() };
  try {
    const g = await graphMatches({
      tenantId: p.tenantId, principals: p.principals, q: p.q,
      sources: p.sources, limit: 20,
    });
    if (g.length) {
      const ids = g.map((x) => x.document_id);
      const rows = await queryAs<CandidateRow>(
        p.tenantId,
        `SELECT d.id, d.title, d.connector, d.path, d.updated_at,
                d.doc_kind, d.word_count, d.page_count, d.author, d.language,
                NULL::text AS body, NULL::text[] AS pass, NULL::text AS snip,
                0::float AS lexical_rank
           FROM documents d
          WHERE d.tenant_id = $1 AND d.id = ANY($2::uuid[]) AND d.status = 'indexed'`,
        [p.tenantId, ids],
      );
      for (const r of rows.rows) graph.rows.set(r.id, r);
      graph.ids = ids.filter((id) => graph.rows.has(id));
    }
  } catch { /* the graph is optional; a missing artifact must not fail a search */ }

  const arms: RankedArm[] = [
    { name: 'lexical', ids: lex.ids },
    { name: 'vector', ids: vec.ids },
    { name: 'conversation', ids: conv.ids },
    { name: 'graph', ids: graph.ids },
  ].filter((a) => a.ids.length > 0);

  // Rows can come from either arm; merge them so a document found by only one
  // arm still has the fields the reranker and the row builder need.
  const allRows = new Map<string, CandidateRow>();
  for (const r of lex.rows.values()) allRows.set(r.id, r);
  for (const r of vec.rows.values()) allRows.set(r.id, r);
  for (const r of conv.rows.values()) allRows.set(r.id, r);
  for (const r of graph.rows.values()) allRows.set(r.id, r);

  // ---- fusion (task 1.4). With one arm this is an order-preserving rescale.
  const fused = arms.length > 1 ? reciprocalRankFusion(arms) : null;
  const candidateIds = fused ? fused.map((f) => f.id) : (arms[0]?.ids ?? []);

  // Backfill snippet and body for the ids that survived fusion only. Arms
  // deliberately return these columns as NULL (see the vector arm): filling
  // them for every candidate before fusion was spending ~1s per search on
  // rows the reranker never reads.
  const missing = candidateIds.filter((id) => {
    const r = allRows.get(id);
    return r && (!r.body || r.body.length === 0 || !r.snip);
  });
  if (missing.length > 0) {
    const parts = await queryAs<{ document_id: string; ordinal: number; text: string; label: string | null }>(
      p.tenantId,
      `SELECT document_id, ordinal, text, label
         FROM chunks
        WHERE tenant_id = $1 AND document_id = ANY($2::uuid[])
        ORDER BY document_id, ordinal`,
      [p.tenantId, missing],
    );
    const byDoc = new Map<string, { text: string; label: string | null }[]>();
    for (const c of parts.rows) {
      const arr = byDoc.get(c.document_id) ?? [];
      arr.push({ text: c.text, label: c.label });
      byDoc.set(c.document_id, arr);
    }
    for (const id of missing) {
      const row = allRows.get(id);
      const chunksForDoc = byDoc.get(id);
      if (!row || !chunksForDoc || chunksForDoc.length === 0) continue;
      row.body = chunksForDoc.map((c) => c.text);
      const first = chunksForDoc[0];
      if (first) row.snip = first.text;
      row.pass = Array.from(new Set(chunksForDoc.map((c) => c.label).filter(Boolean) as string[]));
    }
  }

  const docs: ScoreDoc[] = [];
  for (const id of candidateIds) {
    const r = allRows.get(id);
    if (!r) continue;
    docs.push({
      id: r.id,
      title: r.title,
      path: r.path,
      snip: r.snip,
      pass: (r.pass ?? []).filter(Boolean) as string[],
      body: r.body ?? [],
    });
  }

  // ---- intent routing (task 1.7), resolved against the real corpus
  const basenames = await corpusBasenames(p.tenantId, p.principals);
  const namedFile = matchesBasename(p.q, basenames);
  const intent = classify(p.q, namedFile, false);

  /**
   * The density gate asks "is there enough evidence to answer at all" and judges
   * it by an absolute score floor. That floor was calibrated on long prose, where
   * a document repeats its subject many times. It fails two cases that are
   * obviously matches:
   *
   *   1. a unique identifier — a reference, order or ticket code
   *      (PENDRIVE-2026-XQ71, QT-8812, PO-77812). It appears once, so its raw
   *      score is near zero, and the user is shown "visually similar" images
   *      instead of the document containing the string they typed.
   *   2. a short note that matches every word of the query but is 40 words long,
   *      so it can never reach an absolute score built for 40,000 documents.
   *
   * Both are decided by coverage, not by magnitude — computed below once the
   * reranker has run. MIN_DENSITY itself is untouched, so ordinary prose queries
   * are still refused.
   */
  const queryIdentifiers = (p.q.match(/[A-Za-z0-9][A-Za-z0-9_-]{3,}/g) ?? [])
    .filter((t) => /\d/.test(t) && /[A-Za-z]/.test(t))
    .map((t) => t.toLowerCase());

  if (!docs.length) {
    return empty('no documents in scope contain any term from this query', intent);
  }

  // ---- the ported reranker (tasks 1.5, 1.6)
  const ranked = rank(p.q, docs);

  // Searching a file's NAME should surface the file with that name. The reranker
  // scores body text, so a short document whose title matches exactly can lose to
  // a long one that mentions the words in passing. A stable partition fixes that
  // without disturbing the order within either group.
  // Read the flag from the lexical arm specifically: allRows merges every arm and
  // a later arm's row overwrites this one, losing title_hit.
  const titleMatched = new Set(
    [...lex.rows.values()].filter((r) => r.title_hit).map((r) => r.id),
  );

  // Documents that genuinely match, judged by coverage rather than by an absolute
  // score built for long prose: 80%+ of the query terms present, or a verbatim
  // identifier from the query. These must be readable, ranked first, and must not
  // be turned into a refusal.
  const exactIds = new Set(
    ranked.hits.filter((h) => h.cov >= 0.8).map((h) => h.id),
  );
  if (queryIdentifiers.length) {
    for (const d of docs) {
      const hay = [d.title, d.snip ?? '', ...(d.pass ?? []), ...(d.body ?? [])]
        .join(' ')
        .toLowerCase();
      if (queryIdentifiers.some((t) => hay.includes(t))) exactIds.add(d.id);
    }
  }

  if (titleMatched.size || exactIds.size) {
    ranked.hits.sort(
      (a, b) =>
        Number(titleMatched.has(b.id) || exactIds.has(b.id)) -
        Number(titleMatched.has(a.id) || exactIds.has(a.id)),
    );
  }
  if (!ranked.hits.length) {
    return empty('no document matched any term from this query', intent);
  }

  // ---- the ported density gate (task 1.8) and refusal semantics (task 1.9)
  const d = density(ranked);
  if (!p.bypassDensityGate && isNoMatch(ranked) && exactIds.size === 0) {
    return finish({
      refused: true,
      reason: `best match scored ${d.toFixed(3)}, below the density floor of ${FLOOR}`,
      intent,
      hits: [],
      citations: [],
      answer: [],
      diagnostics: { candidates: docs.length, ranked: ranked.hits.length, arms: arms.map((a) => a.name), arm_hits: Object.fromEntries(arms.map((a) => [a.name, a.ids])), density: d, floor: FLOOR },
    });
  }

  const byId = new Map(docs.map((x) => [x.id, x]));
  const hits: SearchHit[] = ranked.hits.slice(0, p.limit).map((h) => {
    const doc = byId.get(h.id)!;
    const row = allRows.get(h.id)!;
    return {
      document_id: h.id,
      title: doc.title,
      source: row.connector,
      path_segments: doc.path ? doc.path.split('/') : [doc.title],
      content_hash: row.content_hash ?? null,
      snippet: row.snip ?? '',
      doc_kind: row.doc_kind ?? null,
      language: row.language ?? null,
      word_count: row.word_count ?? null,
      page_count: row.page_count ?? null,
      author: row.author ?? null,
      modified_at: row.updated_at.toISOString(),
      permission_level: null, // Phase 2 (task 6.3)
      score: Number(h.score.toFixed(4)),
      coverage: Number(h.cov.toFixed(3)),
    };
  });

  // ---- conversation link.
  //      A message hit without thread_id is a dead end in the UI: it renders but
  //      "Open conversation" has nowhere to go. Both message path shapes carry the
  //      external thread id in the first segment (whatsapp://<jid>/<msg>,
  //      gmail://<thread>/<msg>), and message_threads maps that to the UUID the
  //      conversations view routes on. One query for the whole page, not per hit.
  const msgHits = hits.filter((h) => h.source === 'whatsapp' || h.source === 'gmail');
  if (msgHits.length) {
    const externalOf = (id: string): string | null => {
      const raw = byId.get(id)?.path;
      const m = raw ? /^[a-z]+:\/\/([^/]+)\//.exec(raw) : null;
      return m && m[1] ? m[1] : null;
    };
    const pairs = msgHits
      .map((hit) => ({ hit, connector: hit.source, external: externalOf(hit.document_id) }))
      .filter((x): x is { hit: SearchHit; connector: string; external: string } => !!x.external);
    if (pairs.length) {
      const externals = [...new Set(pairs.map((x) => x.external))];
      const rows = await queryAs<{ id: string; connector: string; external_thread_id: string }>(
        p.tenantId,
        `SELECT id::text AS id, connector, external_thread_id
           FROM message_threads
          WHERE tenant_id = $2::uuid
            AND external_thread_id = ANY($1::text[])`,
        [externals, p.tenantId],
      );
      const key = (c: string, e: string) => `${c}\u0000${e}`;
      const byKey = new Map(rows.rows.map((r) => [key(r.connector, r.external_thread_id), r.id]));
      for (const x of pairs) x.hit.thread_id = byKey.get(key(x.connector, x.external)) ?? null;
    }
  }

  // ---- extractive assembly: only for answer-seeking queries, and only ever
  //      verbatim sentences from the documents above
  let answer: SearchResponse['answer'] = [];
  let citations: Citation[] = [];
  if (intent === 'answer') {
    const terms = ranked.terms;
    const top = ranked.hits.slice(0, 3).map((h) => ({ id: h.id, title: byId.get(h.id)!.title }));
    const built = assemble(top, (id) => {
      const doc = byId.get(id)!;
      const passages = (doc.pass ?? []).map((label) => ({ label, text: '' }));
      return evidenceFor(doc.body ?? [], passages, terms);
    });
    answer = built.segments;
    citations = built.citations;
  }

  return finish({
    refused: false,
    reason: null,
    intent,
    hits,
    citations,
    answer,
    diagnostics: {
      candidates: docs.length,
      ranked: ranked.hits.length,
      arms: arms.map((a) => a.name),
      arm_hits: Object.fromEntries(arms.map((a) => [a.name, a.ids])),
      density: d,
      floor: FLOOR,
    },
  });
}


