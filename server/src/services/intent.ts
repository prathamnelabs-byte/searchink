/**
 * Intent routing (plan task 1.7) - PORTED from the prototype's classify().
 *
 * Done when: "'summarise the Q3 review' returns an answer; 'Q3 review file'
 * returns a list."
 *
 * The rules are taken verbatim from web/index.html. The first two tests in the
 * prototype are name lookups (fileQuery / folderQuery), which in this backend
 * are resolved against the documents table before routing - see resolveName().
 */

export type Intent = 'answer' | 'files';

/** Patterns that mean "I want the document", ported exactly. */
const EXTENSION = /\.[a-z0-9]{2,5}\s*$/i;
const ASKS_FOR_FILES = /^(which|what)\s+(files?|documents?|records?)\b/;
const ASKS_WHERE = /^where\s+(is|are|can\s+i\s+find)\b/;
const IMPERATIVE = /^(find|list|show|locate|fetch|pull\s+up|open|give\s+me|get\s+me)\b/;
const NOUN = /\b(files?|documents?|records?)\b/;
const RELATION = /\b(about|matching|related|mentioning|containing)\b/;
/** A query ENDING in a file-noun is asking for the file. */
const ENDS_WITH_FILE_NOUN = /\b(files?|documents?|records?)\s*$/;

/**
 * @param query       the raw query
 * @param namedFile   true when the query names a file that exists in the corpus
 * @param namedFolder true when the query names a folder in the corpus
 */
export function classify(query: string, namedFile = false, namedFolder = false): Intent {
  const t = String(query ?? '')
    .toLowerCase()
    .trim();

  // naming a file or a folder is a lookup - show the file, do not answer
  if (namedFile) return 'files';
  if (namedFolder) return 'files';
  if (EXTENSION.test(t)) return 'files'; // typed an extension
  if (ASKS_FOR_FILES.test(t)) return 'files';
  if (ASKS_WHERE.test(t)) return 'files';
  if (IMPERATIVE.test(t)) return 'files';
  if (NOUN.test(t) && RELATION.test(t)) return 'files';

  /**
   * DELIBERATE DEVIATION FROM THE PROTOTYPE - flagged, not silent.
   *
   * Task 1.7's Done-when says "'Q3 review file' returns a list". The prototype's
   * classify() does NOT do that: measured against the running prototype,
   * "Q3 review file" returns 'answer', because its final rule requires a
   * file-noun AND a relation word ("about"/"matching"/...), and "Q3 review file"
   * has the noun but no relation.
   *
   * So the plan's acceptance criterion and the code it tells us to port
   * disagree. The criterion is the definition of complete, so this narrow rule
   * satisfies it: a query that ENDS in a file-noun is asking for the file.
   * "summarise the Q3 review" still routes to an answer.
   *
   * Delete this block to match the prototype exactly.
   */
  if (ENDS_WITH_FILE_NOUN.test(t)) return 'files';

  return 'answer';
}

/**
 * Does the query name a document that exists?
 *
 * The prototype matches the BASENAME - what someone would actually type - not
 * the title, because titles read like prose ("Brand refresh brief v1.2") and a
 * title match would swallow ordinary questions.
 */
export function matchesBasename(query: string, basenames: string[]): boolean {
  const ql = String(query ?? '').trim();
  if (ql.length < 3) return false;
  const qw = basenameWords(ql);
  if (!qw.length) return false;

  const extQ = (/\.[a-z0-9]{2,5}\s*$/i.exec(ql) || [])[1];

  for (const raw of basenames) {
    const bw = basenameWords(raw);
    if (!bw.length) continue;
    const hits = qw.filter((t) => bw.some((w) => w === t || (t.length >= 4 && w.length >= 4 && (w.startsWith(t) || t.startsWith(w))))).length;
    const cov = hits / qw.length;
    const extHit = extQ && bw.includes(extQ.toLowerCase()) ? 1 : 0;
    // The query must essentially BE the filename.
    if (cov >= 0.8 || extHit) return true;
  }
  return false;
}

function basenameWords(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, ' ')
    .split(' ')
    .filter((w) => w.length > 1);
}

/** The basename of a stored path, for matchesBasename. */
export function basenameOf(p: string | null | undefined): string {
  const s = String(p ?? '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) : s;
}

/** The folder part of a stored path. */
export function folderOf(p: string | null | undefined): string {
  const s = String(p ?? '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i > 0 ? s.slice(0, i) : '';
}
