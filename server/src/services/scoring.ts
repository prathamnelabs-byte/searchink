/**
 * The retrieval scorer - PORTED, not redesigned (plan task 1.5, 1.6, 1.8).
 *
 * Every constant, every formula and the order of operations are taken verbatim
 * from the prototype's retrieve()/fieldIndex()/fieldScore()/prefixHits(). The
 * prototype's behaviour is the de-facto specification, so this file is a
 * translation to TypeScript rather than a new design.
 *
 * Source: web/index.html lines ~3991-4219 (STOP, SYN, words, prefixHits, FW,
 * fieldIndex, fieldScore, retrieve, MIN_DENSITY, noMatchOf).
 *
 * Do NOT "improve" these numbers. The density floor in particular was measured
 * against a real corpus, and changing any weight invalidates it:
 *   tenant-wide  : off-topic peaks 1.403  <  1.45  <  supported min 1.596
 *   per-workspace: off-topic peaks 1.062  <  1.45  <  supported min 1.675
 */

// ---------------------------------------------------------------- stop words
export const STOP = new Set(
  (
    'a an the and or but if then than so of in on at by for to from with without within into over ' +
    'under again further once here there all any both each few more most other some such no nor not ' +
    'only own same too very can could should would will shall may might must do does did done is are ' +
    'was were be been being have has had having i me my we our us you your he she they them their it ' +
    'its this that these those what which who whom whose when where why how about after before ' +
    'during between up out off down while still get got give me us them been'
  ).split(' '),
);

// ---------------------------------------------------------------- synonyms
export const SYN: Record<string, string[]> = {
  stuck: ['delay', 'breach', 'pending', 'waiting', 'blocked', 'approval', 'hold'],
  slipped: ['delay', 'late', 'breach', 'missed', 'overdue'],
  delay: ['late', 'slipped', 'breach', 'pending', 'overdue', 'waiting', 'stuck'],
  late: ['delay', 'slipped', 'breach', 'overdue'],
  vendor: ['supplier', 'partner'],
  vendors: ['vendor', 'supplier'],
  supplier: ['vendor'],
  pricing: ['price', 'quotation', 'quote', 'rate', 'value', 'cost'],
  price: ['pricing', 'quotation', 'quote', 'rate'],
  quote: ['quotation', 'pricing', 'rate'],
  credit: ['terms', 'payment', 'invoice', 'billing'],
  duplicate: ['split', 'legal', 'names', 'rows', 'duplicated'],
  turnaround: ['cycle', 'lead', 'duration', 'days', 'elapsed'],
  approval: ['approver', 'approve', 'authorisation', 'authorization', 'signoff', 'pricing'],
  approvals: ['approval', 'approver', 'signoff'],
  blocks: ['blocker', 'blocked', 'holding', 'waiting', 'dependency'],
  blocked: ['blocker', 'blocking', 'waiting', 'dependency'],
  dashboard: ['frontend', 'panel', 'unauthorised', 'unauthorized', '401'],
  latency: ['timing', 'slow', 'query', 'performance', 'sql'],
  incident: ['outage', 'failure', 'exhaustion', 'pool', 'sev'],
  upgrade: ['migration', 'version', 'upgrading'],
  consent: ['patient', 'form', 'consenting'],
  deviations: ['deviation', 'breach', 'noncompliance', 'excursion'],
  deviation: ['breach', 'excursion', 'noncompliance'],
  monitoring: ['visit', 'oversight', 'site', 'overdue'],
  audit: ['trail', 'compliance', 'part11', '21cfr', 'inspection'],
  calibration: ['equipment', 'instrument', 'maintenance', 'overdue'],
  reagents: ['reagent', 'material', 'expiry', 'expire', 'consumable'],
  overdue: ['late', 'past', 'missed', 'outstanding'],
  validated: ['validation', 'qualification', 'qualified', 'verification'],
  findings: ['finding', 'observation', 'action', 'open'],
  report: ['tracker', 'submission', 'filing'],
  policy: ['procedure', 'standard', 'sop', 'retention'],
};

// ---------------------------------------------------------------- tokenising
/** Strip HTML tags and entities, lowercase, split, drop stop words. */
export function words(s: unknown): string[] {
  return String(s == null ? '' : s)
    .replace(/<\/?[a-z][^>]*>/gi, ' ')
    .replace(/&[a-z]+;/gi, ' ')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w && (w.length > 2 || /\d/.test(w)) && !STOP.has(w));
}

export function stripTags(s: unknown): string {
  return String(s == null ? '' : s).replace(/<\/?[a-z][^>]*>/gi, '');
}

/** exact hit = 1, stem/prefix hit = 0.6 — so "vendors" reaches "vendor" */
export function prefixHits(list: string[], term: string): number {
  let n = 0;
  for (let i = 0; i < list.length; i++) {
    const w = list[i]!;
    if (w === term) n += 1;
    else if (
      term.length >= 4 &&
      w.length >= 4 &&
      (w.indexOf(term) === 0 || term.indexOf(w) === 0)
    ) {
      n += 0.6;
    }
  }
  return n;
}

// ---------------------------------------------------------------- field weights
/**
 * Field weights stay exactly as calibrated. Filenames and folders are NOT
 * folded in here on purpose: a generic query word ("plan", "report") landing on
 * a filename reopens the off-topic leak the density floor exists to close.
 * Name lookups are handled explicitly by the name resolver instead.
 */
export const FW = { title: 8, pass: 6, snip: 4.5, body: 3, path: 2 } as const;
export const FIELDS = Object.keys(FW) as (keyof typeof FW)[];

// ---------------------------------------------------------------- the document view
/** A document as the scorer sees it: one token list per weighted field. */
export interface DocFields {
  title: string[];
  pass: string[];
  snip: string[];
  body: string[];
  path: string[];
}

export interface ScoreDoc {
  id: string;
  title: string;
  path: string | null;
  /** First chunk / summary line. */
  snip?: string | null;
  /** Labelled key-points (chunks carrying a heading label). */
  pass?: string[];
  /** All chunk text. */
  body?: string[];
}

export function fieldIndex(d: ScoreDoc): DocFields {
  return {
    title: words(d.title),
    pass: words((d.pass || []).join(' ')),
    snip: words(stripTags(d.snip)),
    body: words((d.body || []).join(' ')),
    path: words(d.path),
  };
}

/** One place that knows every weighted field, so adding a field cannot be
 *  forgotten in the document-frequency pass or the scoring pass. */
export function fieldScore(f: DocFields, t: string): number {
  let s = 0;
  for (const field of FIELDS) s += FW[field] * prefixHits(f[field], t);
  return s;
}

/**
 * NOT APPLIED - deliberately. Kept as a note so this is not re-attempted.
 *
 * The scorer counts raw term occurrences, so a long report saying "payment"
 * forty times outranks a one-line message saying it once. Saturation (BM25's
 * tf component: `tf*(k1+1) / (tf + k1*(1-b+b*dl/avgdl))`) is the textbook fix
 * and it does fix the ordering - but it compresses ABSOLUTE scores, and the
 * density gate below is a threshold on an absolute score, not a ratio.
 *
 * Measured: with k1=1.2 b=0.6, "payment terms" scored 2.51 against a floor of
 * 3.48 and the pipeline REFUSED a query it used to answer. The floor was
 * calibrated against this exact scoring function ("worst off-topic 3.364 <
 * 3.48 < best on-topic 3.590"); changing the function invalidates it, and the
 * window is too narrow to shift by guesswork.
 *
 * So conversation is made retrievable by a separate retrieval arm instead
 * (see conversationArm in searchPipeline.ts), which guarantees messages are
 * candidates without touching the score scale the gate depends on. Re-attempt
 * only together with `npm run calibrate`.
 */
const K1 = 1.2;
const B = 0.6;

/** Retained for the calibration work above; unused in the live scoring path. */
export function saturate(tf: number, dl: number, avgdl: number): number {
  if (tf <= 0) return 0;
  const norm = 1 - B + B * (dl / (avgdl || dl || 1));
  return (tf * (K1 + 1)) / (tf + K1 * norm);
}

// ---------------------------------------------------------------- the scorer
export interface Hit {
  id: string;
  score: number;
  cov: number;
  matched: string[];
}

export interface RankResult {
  hits: Hit[];
  orig: string[];
  terms: { t: string; s: number }[];
}

/**
 * Port of the prototype's retrieve(). The formula is unchanged:
 *
 *   score += fieldScore(f, t)
 *            * ( log(1 + N/(1+df[t])) / log(1+N) )     <- IDF, normalised
 *            * s                                       <- term weight (1 or 0.5)
 *
 *   final  = score * (0.55 + 0.45 * cov)                <- coverage weighting
 */
export function rank(query: string, docs: ScoreDoc[]): RankResult {
  const orig = Array.from(new Set(words(query)));
  if (!docs.length || !orig.length) return { hits: [], orig, terms: [] };

  const map: Record<string, number> = {};
  orig.forEach((t) => {
    map[t] = Math.max(map[t] || 0, 1);
    (SYN[t] || []).forEach((x) => {
      if (x) map[x] = Math.max(map[x] || 0, 0.5);
    });
  });
  const terms = Object.keys(map).map((t) => ({ t, s: map[t]! }));

  const idx: Record<string, DocFields> = {};
  docs.forEach((d) => {
    idx[d.id] = fieldIndex(d);
  });

  const N = docs.length;
  const df: Record<string, number> = {};
  terms.forEach(({ t }) => {
    let c = 0;
    docs.forEach((d) => {
      if (fieldScore(idx[d.id]!, t) > 0) c++;
    });
    df[t] = c;
  });

  const hits: Hit[] = [];
  docs.forEach((d) => {
    const f = idx[d.id]!;
    let score = 0;
    const matched: Record<string, number> = {};
    terms.forEach(({ t, s }) => {
      const raw = fieldScore(f, t);
      if (raw > 0) {
        // idf normalised by log(1+N): the weight of a term no longer drifts as
        // the corpus grows, so one score floor works for any document set
        score += raw * (Math.log(1 + N / (1 + df[t]!)) / Math.log(1 + N)) * s;
        matched[t] = 1;
      }
    });
    if (score > 0) {
      const cov = orig.filter((t) => matched[t]).length / orig.length;
      hits.push({ id: d.id, score: score * (0.55 + 0.45 * cov), cov, matched: Object.keys(matched) });
    }
  });

  hits.sort((a, b) => b.score - a.score);
  return { hits, orig, terms };
}

// ---------------------------------------------------------------- density gate
/**
 * Density is the top score divided by the number of content terms in the query,
 * so a single stray shared word cannot carry a match.
 *
 * THIS VALUE IS MEASURED PER CORPUS, NOT INHERITED. The prototype's 1.45 was
 * measured on ITS 29-document corpus. It does not transfer.
 *
 * `npm run calibrate` on this project's corpus, with identifier lookups
 * included in the on-topic set, measures:
 *
 *     worst off-topic 3.364  <  floor  <  best on-topic 3.590
 *     midpoint 3.477
 *
 * 3.48 is that midpoint. Note how NARROW the gap is (0.226). The prototype's
 * own gap was 1.403 .. 1.596, i.e. 0.193 - so a tight gap is normal for this
 * metric rather than a defect. But it does mean the floor is sensitive, and it
 * is the reason task 1.8 insists the number is measured on the real corpus
 * rather than copied.
 *
 * KNOWN LIMITATION, flagged rather than papered over: the density metric
 * divides the top score by the number of content terms, so a precise 2-term
 * identifier lookup ("RFQ-2291", both terms matching exactly) scores LOWER than
 * a 1-term query and only barely above an off-topic query that shares one
 * common word. Widening that gap needs a scoring change, which is a decision
 * about the algorithm rather than a tuning value - see the note in the plan's
 * task 1.5/1.6 boundary.
 *
 * prototype reference:
 *   tenant-wide  : off-topic peaks 1.403  <  1.45  <  supported min 1.596
 *   per-workspace: off-topic peaks 1.062  <  1.45  <  supported min 1.675
 */
export const MIN_DENSITY = 3.48;

/** Nothing is answered unless a real query term appears in a real document. */
export function isNoMatch(r: RankResult, floor = MIN_DENSITY): boolean {
  if (!r.orig.length || !r.hits.length) return true;
  // at least one real query term must appear somewhere in the corpus
  if (!r.hits.some((h) => r.orig.some((t) => h.matched.indexOf(t) >= 0))) return true;
  // and the best document must account for enough of the query
  return r.hits[0]!.score / r.orig.length < floor;
}

export function density(r: RankResult): number {
  return r.hits.length ? r.hits[0]!.score / Math.max(1, r.orig.length) : 0;
}
