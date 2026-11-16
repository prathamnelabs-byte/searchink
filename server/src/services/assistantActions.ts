/**
 * Things the assistant can DO, not just say.
 *
 * Two intents are recognised from the question itself:
 *
 *   create  - "make me a document about X", "export this as a spreadsheet"
 *             drafts from the same evidence an answer would use, then writes a
 *             real file through the generator and indexes it, so the result is
 *             openable and searchable like anything else.
 *
 *   analyse - "how many documents per month", "break this down by source",
 *             "chart the trend"
 *             counts the ACTUAL corpus and returns the numbers with chart data.
 *             Every figure comes from the index; nothing is estimated, and an
 *             empty slice is reported as empty rather than drawn as a zero.
 */
import { queryAs } from '../db.js';
import { generateDocument, type GenFormat } from './generation.js';

export type ActionKind = 'create' | 'analyse' | 'none';

export interface ChartBlock {
  kind: 'bars' | 'line';
  title: string;
  caption: string;
  series: Array<{ label: string; value: number }>;
}

export interface AnalysisBlock {
  /** What was actually counted, in the user's words. */
  headline: string;
  figures: Array<{ label: string; value: number; unit: string }>;
  charts: ChartBlock[];
  /**
   * What the documents actually say, when the question named a subject. Present
   * instead of relying on index counts alone: a bar chart of "documents by source"
   * answers nothing a person asked about their material.
   */
  content?: {
    /** Written by the model from these passages, or null when no model is configured. */
    summary: string | null;
    /** One line per document, taken from that document's own opening text. */
    key_points: Array<{ document_id: string; title: string; point: string }>;
    /** How many documents the analysis actually read. */
    documents_read: number;
  };
}

export interface CreatedBlock {
  document_id: string;
  title: string;
  format: string;
  file_path: string;
  bytes: number;
  searchable: boolean;
}

const CREATE_VERB = /\b(create|make|generate|write|draft|prepare|produce|export|save)\b/i;
const DOC_NOUN = /\b(document|doc|file|report|docx|word|spreadsheet|xlsx|excel|csv|pdf|letter|memo|brief|note|summary)\b/i;
const ANALYSE = /\b(analyse|analyze|analysis|chart|charts|graph|graphs|plot|trend|trends|breakdown|break down|distribution|compare|comparison|statistics|stats|how many|count|over time|per month|by month|by source|by department)\b/i;

/** Strip the instruction so the topic remains: "make a doc about Odoo" -> "Odoo". */
function topicOf(q: string): string {
  let t = q
    .replace(/^\s*(please\s+)?/i, '')
    .replace(/\b(can you|could you|would you|i want to|i need to|i want|help me)\b/gi, ' ')
    // a trailing instruction is not part of the subject: "… and summarize the emails"
    .replace(/\s+and\s+(summari[sz]e|include|add|make|create|write|use|with|then)\b.*$/i, ' ')
    .replace(/\b(create|make|generate|write|draft|prepare|produce|export|save)\b/gi, ' ')
    .replace(/\b(an?|the)\s+(new\s+)?(document|doc|file|report|docx|word|spreadsheet|xlsx|excel|csv|pdf|letter|memo|brief|note)\b/gi, ' ')
    .replace(/\b(about|on|for|regarding|covering|from|of)\b/gi, ' ')
    .replace(/\b(format|as|in)\s+(docx|xlsx|csv|md|pdf|word|excel)\b/gi, ' ')
    .replace(/\b(docx|xlsx|csv|pdf)\b/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/^[:\-–—\s]+|[:\-–—\s]+$/g, '')
    // a leading article reads wrong in a filename
    .replace(/^(the|a|an)\s+/i, '');
  return t;
}

/** Which file format the request implies. */
function formatOf(q: string): GenFormat {
  if (/\b(xlsx|excel|spreadsheet)\b/i.test(q)) return 'xlsx';
  if (/\bcsv\b/i.test(q)) return 'csv';
  if (/\b(md|markdown)\b/i.test(q)) return 'md';
  if (/\b(html)\b/i.test(q)) return 'html';
  if (/\b(txt|text file)\b/i.test(q)) return 'txt';
  return 'docx';
}

/**
 * Words that describe the census itself and can never be a subject.
 */
const CENSUS_WORDS =
  /^(?:source|sources|department|departments|month|months|time|week|weeks|day|days|year|years|type|types|kind|kinds|format|formats|me|us|them|it|this|that|everything|all|workspace|corpus|documents?|files?)$/i;

/** A trailing document noun narrows WHAT is read, not WHICH subject. */
const DOC_TAIL =
  /\s+(?:document|documents|doc|docs|file|files|report|reports|pdf|deck|decks|slides?|email|emails|mail|mails|chat|chats|message|messages|note|notes|spreadsheet|spreadsheets|sheet|sheets)$/i;

/** Cut an instruction trail ("… to be explained visually") off a subject. */
const FILLER_TAIL =
  /\b(?:to\s+be|visually|in\s+detail|in\s+short|explain|explained|explaining|show|shown|describe|described|display|displayed|present|presented|for\s+me|please)\b.*$/i;

/** Tidy a candidate subject, or '' when it is really the census itself. */
function cleanSubject(raw: string): string {
  let t = raw
    .replace(/\b(?:by|per|over|across|in|from)\b.*$/i, ' ')
    .replace(FILLER_TAIL, ' ')
    .replace(/[?.!,]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

  for (let i = 0; i < 4 && t; i++) {
    const next = t.replace(/\s+/g, ' ').replace(DOC_TAIL, '').trim();
    if (next === t) break;
    t = next;
  }

  t = t.replace(/^(?:the|a|an|my|our|these|those)\s+/i, '').trim();
  if (!t) return '';
  if (CENSUS_WORDS.test(t)) return '';
  // A whole sentence left over is not a subject: counting the workspace is more
  // honest than searching for an instruction.
  if (t.split(/\s+/).length > 10) return '';
  return t;
}

/** The words an analysis actually matches on, so punctuation and spacing in the
 *  question cannot defeat it ("searchink pitchdeck" still finds "SearchInk Pitch
 *  Deck"). Terms are OR-ed, which is why each must be meaningful on its own. */
export function analysisTerms(topic: string): string[] {
  const words = topic
    .toLowerCase()
    .match(/[a-z0-9][a-z0-9-]{2,}/g) ?? [];
  const seen = new Set<string>();
  for (const w of words) {
    if (CENSUS_WORDS.test(w)) continue;
    if (w.length < 3) continue;
    seen.add(w);
    if (seen.size >= 5) break;
  }
  return [...seen];
}

/**
 * The subject of an ANALYSIS question, or '' for "the whole workspace".
 *
 * Three shapes must be distinguished; conflating them is what made analysis
 * useless:
 *
 *   "how many documents by source"    -> ''        (a census: the counts ARE the answer)
 *   "analyse the Odoo emails"         -> "Odoo"    (the verb is instruction, not subject)
 *   "analysis of the SearchInk deck"  -> "SearchInk" (a trailing noun is not the subject)
 *
 * The previous version only recognised an "about X" phrase, so every other
 * phrasing produced an empty subject, the whole workspace was counted, and the
 * reader got a bar chart of file counts instead of anything about their material.
 */
export function analysisTopic(q: string): string {
  // An explicit "about X" phrase is the most reliable signal when present.
  const explicit = q.match(/\b(?:about|mentioning|mention|related to|regarding|containing)\s+(.+)$/i);
  if (explicit) {
    const t = cleanSubject(explicit[1] ?? '');
    if (t) return t;
  }

  // Otherwise strip the instruction and keep the remainder as the subject.
  const stripped = q
    .replace(/^\s*(?:please\s+)?/i, '')
    .replace(/\b(?:can you|could you|would you|will you|i want to|i need to|i want|help me|give me|show me|get me|let me see|tell me)\b/gi, ' ')
    .replace(/\b(?:an?|the)\s+(?:analysis|breakdown|summary|overview|comparison|report|details)\s+(?:of|for|on|about)\b/gi, ' ')
    .replace(/\b(?:analysis|breakdown|summary|overview|comparison|statistics|stats|trends?|distribution|details)\s+(?:of|for|on|about)\b/gi, ' ')
    .replace(/\b(?:analyse|analyze|summari[sz]e|summarize|explain|describe|compare|chart|graph|plot|count|break down|provide|give)\b/gi, ' ')
    .replace(/\b(?:how many|number of|total)\b/gi, ' ')
    .replace(/\b(?:by|per|across|over)\s+(?:source|sources|department|departments|month|months|time|week|weeks|day|days|year|years|type|types|kind|kinds|format|formats)\b/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return cleanSubject(stripped);
}

export function detectAction(q: string): { kind: ActionKind; topic: string; format: GenFormat } {
  // "make a summary of X" is a document request; "summarise X" is a question.
  if (CREATE_VERB.test(q) && DOC_NOUN.test(q)) {
    const topic = topicOf(q);
    return { kind: 'create', topic: topic || 'Workspace summary', format: formatOf(q) };
  }
  if (ANALYSE.test(q)) {
    return { kind: 'analyse', topic: analysisTopic(q), format: 'docx' };
  }
  return { kind: 'none', topic: topicOf(q), format: 'docx' };
}

/** The ACL rule every aggregate must carry, so a count never includes a document the caller cannot read. */
const ACL = `EXISTS (SELECT 1 FROM acl_entries a
                  WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id
                    AND a.permission IN ('read','write','admin')
                    AND a.principal = ANY($2::text[]))`;

const sourceLabel = (c: string): string => {
  const v = (c || '').toLowerCase();
  if (v === 'whatsapp') return 'WhatsApp';
  if (v === 'gmail') return 'Gmail';
  if (v === 'gdrive' || v === 'google-drive') return 'Google Drive';
  if (v === 'graph') return 'Related files';
  if (v.startsWith('local-')) {
    const seg = v.slice(6).replace(/-/g, ' ');
    return seg.charAt(0).toUpperCase() + seg.slice(1);
  }
  return c || 'Files';
};

/**
 * Count the corpus for a topic (or the whole workspace when the topic is empty).
 * Every query carries the ACL predicate, so two people asking the same question
 * get counts for what each of them may actually read.
 */
export async function analyseCorpus(
  tenantId: string,
  principals: string[],
  topic: string,
): Promise<AnalysisBlock> {
  // Match on the subject's words rather than the literal phrase: a question
  // says "searchink pitchdeck" while the document is titled "SearchInk Pitch
  // Deck", and a phrase match would report nothing at all.
  const patterns = topic ? analysisTerms(topic).map((t) => `%${t}%`) : [];
  const scope = patterns.length
    ? `AND EXISTS (SELECT 1 FROM chunks c WHERE c.document_id = d.id AND c.tenant_id = d.tenant_id
                     AND EXISTS (SELECT 1 FROM unnest($3::text[]) pat WHERE c.text ILIKE pat))`
    : '';

  const bySource = await queryAs<{ connector: string; n: number }>(
    tenantId,
    `SELECT d.connector, count(DISTINCT d.id)::int AS n
       FROM documents d
      WHERE d.tenant_id = $1 AND d.status = 'indexed' AND ${ACL} ${scope}
      GROUP BY 1 ORDER BY n DESC LIMIT 8`,
    [tenantId, principals, ...(patterns.length ? [patterns] : [])],
  ).catch(() => ({ rows: [] as Array<{ connector: string; n: number }> }));

  const byMonth = await queryAs<{ month: string; n: number }>(
    tenantId,
    `SELECT to_char(d.updated_at, 'YYYY-MM') AS month, count(DISTINCT d.id)::int AS n
       FROM documents d
      WHERE d.tenant_id = $1 AND d.status = 'indexed' AND ${ACL}
        AND d.updated_at > now() - interval '12 months' ${scope}
      GROUP BY 1 ORDER BY 1`,
    [tenantId, principals, ...(patterns.length ? [patterns] : [])],
  ).catch(() => ({ rows: [] as Array<{ month: string; n: number }> }));

  const byDept = await queryAs<{ name: string | null; n: number }>(
    tenantId,
    `SELECT dep.name, count(DISTINCT d.id)::int AS n
       FROM documents d
       LEFT JOIN departments dep ON dep.id = d.department_id AND dep.tenant_id = d.tenant_id
      WHERE d.tenant_id = $1 AND d.status = 'indexed' AND ${ACL} ${scope}
      GROUP BY 1 ORDER BY n DESC LIMIT 8`,
    [tenantId, principals, ...(patterns.length ? [patterns] : [])],
  ).catch(() => ({ rows: [] as Array<{ name: string | null; n: number }> }));

  const totals = await queryAs<{ docs: number; chunks: number; words: number }>(
    tenantId,
    `SELECT count(DISTINCT d.id)::int AS docs,
            count(c.id)::int AS chunks,
            coalesce(sum(DISTINCT d.word_count), 0)::bigint AS words
       FROM documents d LEFT JOIN chunks c ON c.document_id = d.id AND c.tenant_id = d.tenant_id
      WHERE d.tenant_id = $1 AND d.status = 'indexed' AND ${ACL} ${scope}`,
    [tenantId, principals, ...(patterns.length ? [patterns] : [])],
  ).catch(() => ({ rows: [{ docs: 0, chunks: 0, words: 0 }] }));

  const t = totals.rows[0] ?? { docs: 0, chunks: 0, words: 0 };
  const sources = bySource.rows;
  const months = byMonth.rows;
  const depts = byDept.rows;

  const topSource = sources[0];
  const headline = topic
    ? `${t.docs.toLocaleString('en-IN')} documents mention “${topic}” across ${sources.length} source${sources.length === 1 ? '' : 's'}.`
    : `Your workspace holds ${t.docs.toLocaleString('en-IN')} indexed documents from ${sources.length} source${sources.length === 1 ? '' : 's'}.`;

  const charts: ChartBlock[] = [];
  if (sources.length) {
    charts.push({
      kind: 'bars',
      title: 'Where the documents come from',
      caption: topic ? `Documents mentioning “${topic}”, by source` : 'All indexed documents, by source',
      series: sources.map((s) => ({ label: sourceLabel(s.connector), value: s.n })),
    });
  }
  if (months.length > 1) {
    charts.push({
      kind: 'line',
      title: 'Activity over the last 12 months',
      caption: 'Documents added or changed each month',
      series: months.map((m) => ({ label: m.month, value: m.n })),
    });
  }
  if (depts.length > 1) {
    charts.push({
      kind: 'bars',
      title: 'By department',
      caption: 'Documents assigned to each department',
      series: depts.map((d) => ({ label: d.name || 'Unassigned', value: d.n })),
    });
  }

  return {
    headline: topSource
      ? `${headline} The largest share is ${sourceLabel(topSource.connector)} with ${topSource.n.toLocaleString('en-IN')}.`
      : headline,
    figures: [
      { label: 'Documents', value: t.docs, unit: '' },
      { label: 'Passages', value: t.chunks, unit: '' },
      { label: 'Words', value: Number(t.words), unit: '' },
    ],
    charts,
  };
}

/** Write a real file from the assistant's own answer, then index it. */
export async function createFromAnswer(input: {
  tenantId: string;
  userId: string;
  principals: string[];
  title: string;
  body: string;
  format: GenFormat;
  prompt: string;
}): Promise<CreatedBlock | { error: string }> {
  try {
    const out = await generateDocument({
      tenantId: input.tenantId,
      userId: input.userId,
      principals: input.principals,
      title: (input.title || 'Generated document').slice(0, 120),
      body: input.body,
      format: input.format,
      prompt: input.prompt,
    });
    return {
      document_id: out.document_id ?? '',
      title: out.title,
      format: out.format,
      file_path: out.file_path ?? '',
      bytes: out.bytes,
      searchable: out.searchable,
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * What the matching documents are about, rather than how many of them exist.
 *
 * Reads the opening of each matching document, then reports:
 *   - the words the material itself uses most (a content chart, not a count of rows)
 *   - how much of the material each document contributes
 *   - one key line per document, quoted from that document
 *
 * Everything here is derived from the retrieved passages. Nothing is estimated and
 * no figure is invented; the written summary is added by the caller, which is the
 * only part that needs a model.
 */
export async function analyseContent(
  tenantId: string,
  principals: string[],
  topic: string,
): Promise<{
  charts: ChartBlock[];
  key_points: Array<{ document_id: string; title: string; point: string }>;
  passages: Array<{ n: number; title: string; text: string }>;
}> {
  const patterns = analysisTerms(topic).map((t) => `%${t}%`);
  if (!patterns.length) return { charts: [], key_points: [], passages: [] };
  const docs = await queryAs<{ id: string; title: string; word_count: number | null }>(
    tenantId,
    `SELECT DISTINCT d.id, d.title, d.word_count
       FROM documents d
       JOIN chunks c ON c.document_id = d.id AND c.tenant_id = d.tenant_id
      WHERE d.tenant_id = $1 AND d.status = 'indexed' AND ${ACL}
        AND EXISTS (SELECT 1 FROM unnest($3::text[]) pat WHERE c.text ILIKE pat)
      ORDER BY d.word_count DESC NULLS LAST
      LIMIT 6`,
    [tenantId, principals, patterns],
  ).catch(() => ({ rows: [] as Array<{ id: string; title: string; word_count: number | null }> }));

  if (!docs.rows.length) {
    return { charts: [], key_points: [], passages: [] };
  }

  const passages: Array<{ n: number; title: string; text: string }> = [];
  const key_points: Array<{ document_id: string; title: string; point: string }> = [];
  const terms = new Map<string, number>();

  const STOP = new Set(('the and for that with this from have has had are was were will would can could shall should not but all any our your their its his her ' +
    'they them there here when where what which who whom whose been being into over under about after before during between more most other some such only own same than too very just also may might must does did doing done page pages document documents ' +
    'report reports section sections prepared dated date subject regarding').split(' '));

  for (let i = 0; i < docs.rows.length; i++) {
    const d = docs.rows[i]!;
    const chunk = await queryAs<{ text: string }>(
      tenantId,
      'SELECT text FROM chunks WHERE document_id = $1 AND tenant_id = $2 ORDER BY ordinal LIMIT 1',
      [d.id, tenantId],
    ).catch(() => ({ rows: [] as Array<{ text: string }> }));
    const raw = chunk.rows[0]?.text ?? '';
    // Drop the ingestion metadata prefix ("file · owner · kind") so the analysis
    // reads the document, not our own bookkeeping.
    const body = raw.replace(/^[^\n]*\u00b7[^\n]*\n?/, '').trim() || raw.trim();
    if (!body) continue;

    passages.push({ n: i + 1, title: d.title, text: body.slice(0, 1400) });

    const firstLine = body.split(/\n+/).map((l) => l.trim()).find((l) =>
      l.length >= 20 && l.length <= 180 && /[a-z]{3}/i.test(l));
    if (firstLine) {
      key_points.push({ document_id: d.id, title: d.title, point: firstLine.slice(0, 180) });
    }

    for (const w of body.toLowerCase().match(/[a-z][a-z-]{3,}/g) ?? []) {
      if (STOP.has(w)) continue;
      terms.set(w, (terms.get(w) ?? 0) + 1);
    }
  }

  if (!passages.length) return { charts: [], key_points: [], passages: [] };

  const topTerms = [...terms.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 9)
    .map(([label, value]) => ({ label, value }));

  const perDoc = docs.rows
    .filter((d) => passages.some((p) => p.title === d.title))
    .map((d) => ({ label: d.title.slice(0, 22), value: d.word_count ?? 0 }))
    .filter((x) => x.value > 0);

  const charts: ChartBlock[] = [];
  if (topTerms.length) {
    charts.push({
      kind: 'bars',
      title: 'What this material is about',
      caption: 'The words these documents use most, counted in their own text',
      series: topTerms,
    });
  }
  if (perDoc.length > 1) {
    charts.push({
      kind: 'bars',
      title: 'How much each document contributes',
      caption: 'Words per document, from the index',
      series: perDoc,
    });
  }

  return { charts, key_points, passages };
}
