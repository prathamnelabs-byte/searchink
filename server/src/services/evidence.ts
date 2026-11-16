/**
 * Extractive evidence assembly - PORTED from the prototype's
 * sentenceSplit()/scoreText()/evidenceFor().
 *
 * This is the property the whole product rests on: an answer is assembled by
 * COPYING sentences out of the matched documents. Nothing is rewritten,
 * summarised or generated, so the search path is structurally incapable of
 * producing a sentence the documents do not contain.
 *
 * Phase 1's goal is "ranked, grounded, and able to refuse" - this file is the
 * "grounded" half, and the density gate is the "refuse" half.
 */
import { prefixHits, stripTags, words } from './scoring.js';

/** A sentence is only eligible if it carries enough context to be worth
 *  quoting; the prototype's threshold is 34 characters. */
const MIN_SENTENCE_CHARS = 34;

/** Ported verbatim: split after . ! ? when the next character starts a
 *  sentence, then drop anything too short to be evidence. */
export function sentenceSplit(p: string): string[] {
  return String(p)
    .split(/(?<=[.!?])\s+(?=[<A-Z(0-9])/)
    .map((s) => s.trim())
    .filter((s) => s.length > MIN_SENTENCE_CHARS);
}

export interface WeightedTerm {
  t: string;
  s: number;
}

/** Sum of the weights of the query terms this text actually contains. */
export function scoreText(txt: string, terms: WeightedTerm[]): number {
  const w = words(txt);
  if (!w.length) return 0;
  let sc = 0;
  terms.forEach(({ t, s }) => {
    if (prefixHits(w, t) > 0) sc += s;
  });
  return sc;
}

export interface Sentence {
  text: string;
  score: number;
}

export interface Passage {
  label: string;
  text: string;
  score: number;
}

export interface Evidence {
  sentences: Sentence[];
  passages: Passage[];
}

/**
 * Every sentence and labelled passage in a document that contains a query
 * term, scored and ordered. Nothing is invented: each entry is a verbatim
 * slice of the document.
 */
export function evidenceFor(
  body: string[],
  passages: { label: string | null; text: string }[],
  terms: WeightedTerm[],
): Evidence {
  const sentences: Sentence[] = [];
  for (const p of body) {
    for (const s of sentenceSplit(p)) {
      const sc = scoreText(s, terms);
      if (sc > 0) sentences.push({ text: s, score: sc });
    }
  }

  const scoredPassages: Passage[] = [];
  for (const p of passages) {
    const label = p.label ?? '';
    const sc = scoreText(label + ' ' + stripTags(p.text), terms);
    if (sc > 0) scoredPassages.push({ label, text: stripTags(p.text), score: sc });
  }

  sentences.sort((a, b) => b.score - a.score);
  scoredPassages.sort((a, b) => b.score - a.score);
  return { sentences, passages: scoredPassages };
}

export interface Citation {
  document_id: string;
  title: string;
  /** Index into the assembled answer's segment list. */
  quote: string;
}

export interface AssembledAnswer {
  /** Verbatim sentences, in the order shown. */
  segments: { text: string; document_id: string; title: string }[];
  citations: Citation[];
}

/**
 * Build an answer from the top-ranked documents.
 *
 * Every segment is a verbatim sentence from a real document, and each carries
 * the id of the document it came from, so a citation always resolves.
 *
 * @param ranked      documents in reranked order, best first
 * @param evidenceOf  evidence extracted per document id
 * @param maxSegments how many sentences the answer may contain
 */
export function assemble(
  ranked: { id: string; title: string }[],
  evidenceOf: (id: string) => Evidence,
  maxSegments = 4,
): AssembledAnswer {
  const segments: AssembledAnswer['segments'] = [];
  const citations: Citation[] = [];
  const seen = new Set<string>();

  for (const doc of ranked) {
    const ev = evidenceOf(doc.id);
    const pool = [...ev.passages.map((p) => p.text), ...ev.sentences.map((s) => s.text)];

    for (const text of pool) {
      if (segments.length >= maxSegments) break;
      const key = text.slice(0, 80);
      if (seen.has(key)) continue; // never repeat the same sentence
      seen.add(key);
      segments.push({ text, document_id: doc.id, title: doc.title });
      citations.push({ document_id: doc.id, title: doc.title, quote: text });
    }
    if (segments.length >= maxSegments) break;
  }

  return { segments, citations };
}
