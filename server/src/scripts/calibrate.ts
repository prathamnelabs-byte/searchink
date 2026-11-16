/**
 * Calibration script (plan task 1.8).
 *
 * Done when: "the script prints a number, and you set the floor inside the
 * measured gap."
 *
 * It measures, on the real corpus:
 *   - the WORST off-topic density  (the highest score any irrelevant query gets)
 *   - the BEST on-topic density    (the lowest score any relevant query gets)
 * and prints the gap between them. The floor belongs inside that gap.
 *
 * It also reports how the gap behaves as the corpus grows, because that is the
 * property the floor actually depends on.
 *
 * Usage:
 *   npm run calibrate
 *   npm run calibrate -- --json
 */
import { closePool, query } from '../db.js';
import { MIN_DENSITY, density, rank, type ScoreDoc } from '../services/scoring.js';

/** Queries that MUST be answered. */
const ON_TOPIC = [
  // Single strong terms.
  'turnaround',
  'win rate',
  // Multi-term natural language.
  'q3 rfq review',
  'median turnaround days',
  'operations review',
  // IDENTIFIER LOOKUPS. These are the queries the density metric handles worst:
  // both terms match exactly, but the density divides by the number of content
  // terms, so a precise 2-term lookup scores LOWER than a single-word query.
  // Leaving them out of the calibration would flatter the measured gap.
  'RFQ-2291',
  'RFQ-2318',
  'p95 latency',
  'pool timeout',
  'credit terms',
];

/** Queries that MUST be refused - nothing in the corpus supports them. */
const OFF_TOPIC = [
  // No shared terms at all: the easy case.
  'what is the capital of france',
  'photosynthesis chlorophyll',
  'quantum chromodynamics',
  // NEAR MISSES. These share ordinary words with the corpus and are the reason
  // the density floor exists: a single stray shared word must not carry a match.
  'review of the best pizza in town',
  'price of tea in china',
  'office furniture delivery schedule',
  'hotel booking confirmation number',
  'how to fix a bicycle gear',
  'weather forecast for the weekend',
  'recipe for sourdough bread',
];

/** Filler used to simulate a larger corpus, to test floor stability. */
const FILLER = [
  'wholly unrelated filler content regarding logistics and shipping schedules',
  'miscellaneous remarks about office furniture and stationery supplies',
  'random notes concerning travel arrangements and hotel bookings',
];

async function loadCorpus(tenantSlug: string): Promise<ScoreDoc[]> {
  const t = await query<{ id: string }>(`SELECT id FROM tenants WHERE slug = $1`, [tenantSlug]);
  const tenantId = t.rows[0]?.id;
  if (!tenantId) throw new Error(`no tenant "${tenantSlug}" - run npm run seed`);

  const rows = await query<{
    id: string;
    title: string;
    path: string | null;
    body: string[];
    pass: string[];
    snip: string | null;
  }>(
    `SELECT d.id,
            d.title,
            d.path,
            array_agg(c.text ORDER BY c.ordinal)                       AS body,
            array_agg(DISTINCT c.label) FILTER (WHERE c.label IS NOT NULL) AS pass,
            (array_agg(c.text ORDER BY c.ordinal))[1]                   AS snip
       FROM documents d
       JOIN chunks c ON c.document_id = d.id
      WHERE d.tenant_id = $1 AND d.status = 'indexed'
      GROUP BY d.id, d.title, d.path`,
    [tenantId],
  );

  return rows.rows.map((r) => ({
    id: r.id,
    title: r.title,
    path: r.path,
    body: r.body ?? [],
    pass: (r.pass ?? []).filter(Boolean) as string[],
    snip: r.snip,
  }));
}

function fillerDocs(n: number, offset = 0): ScoreDoc[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `filler-${offset + i}`,
    title: 'Filler document',
    path: 'Filler/notes.md',
    body: [FILLER[i % FILLER.length]!],
    pass: [],
    snip: FILLER[i % FILLER.length]!,
  }));
}

function measure(corpus: ScoreDoc[]): {
  worstOff: number;
  bestOn: number;
  gap: number;
  mid: number;
  offDetail: { q: string; d: number }[];
  onDetail: { q: string; d: number }[];
} {
  const offDetail = OFF_TOPIC.map((q) => ({ q, d: density(rank(q, corpus)) }));
  const onDetail = ON_TOPIC.map((q) => ({ q, d: density(rank(q, corpus)) }));
  const worstOff = Math.max(...offDetail.map((x) => x.d));
  const bestOn = Math.min(...onDetail.map((x) => x.d));
  return {
    worstOff,
    bestOn,
    gap: bestOn - worstOff,
    mid: (worstOff + bestOn) / 2,
    offDetail,
    onDetail,
  };
}

async function main(): Promise<void> {
  const asJson = process.argv.includes('--json');
  const corpus = await loadCorpus(process.env.DEV_TENANT_SLUG ?? 'nelabs');

  if (!corpus.length) {
    console.error('Corpus is empty. Drop files in the watched folder and run npm run ingest.');
    process.exitCode = 1;
    return;
  }

  const report: Record<string, unknown> = { corpus_documents: corpus.length, stages: [] };

  console.log(`\nCalibration on ${corpus.length} indexed document(s)\n`);
  console.log('  stage            docs   worst off-topic   best on-topic      gap');
  console.log('  ' + '-'.repeat(68));

  const stages: { label: string; c: ScoreDoc[] }[] = [
    { label: 'real corpus', c: corpus },
    { label: '+1k filler', c: [...corpus, ...fillerDocs(1_000)] },
    { label: '+10k filler', c: [...corpus, ...fillerDocs(10_000, 1_000)] },
  ];

  const rows = stages.map((s) => ({ label: s.label, n: s.c.length, m: measure(s.c) }));
  for (const r of rows) {
    console.log(
      `  ${r.label.padEnd(16)} ${String(r.n).padStart(5)}   ` +
        `${r.m.worstOff.toFixed(3).padStart(12)}   ` +
        `${r.m.bestOn.toFixed(3).padStart(12)}   ` +
        `${r.m.gap.toFixed(3).padStart(7)}`,
    );
    (report.stages as unknown[]).push({
      stage: r.label,
      documents: r.n,
      worst_off_topic: Number(r.m.worstOff.toFixed(3)),
      best_on_topic: Number(r.m.bestOn.toFixed(3)),
      gap: Number(r.m.gap.toFixed(3)),
    });
  }

  const real = rows[0]!.m;
  console.log(`\n  off-topic detail (real corpus):`);
  for (const x of real.offDetail) console.log(`    ${x.d.toFixed(3)}  ${x.q}`);
  console.log(`\n  on-topic detail (real corpus):`);
  for (const x of real.onDetail) console.log(`    ${x.d.toFixed(3)}  ${x.q}`);

  const floorOk = MIN_DENSITY > real.worstOff && MIN_DENSITY < real.bestOn;
  console.log(`\n  measured gap      : ${real.worstOff.toFixed(3)}  <  floor  <  ${real.bestOn.toFixed(3)}`);
  console.log(`  midpoint of gap   : ${real.mid.toFixed(3)}`);
  console.log(`  configured floor  : ${MIN_DENSITY}`);
  console.log(
    `  verdict           : ${floorOk ? 'floor sits inside the measured gap' : 'FLOOR IS OUTSIDE THE MEASURED GAP'}\n`,
  );

  const last = rows[rows.length - 1]!.m;
  const gapHolds = last.worstOff < last.bestOn;
  console.log(`  at ${rows[rows.length - 1]!.n} documents the gap is ${last.worstOff.toFixed(3)} .. ${last.bestOn.toFixed(3)}`);
  console.log(`  gap survives corpus growth: ${gapHolds ? 'yes' : 'NO'}\n`);

  (report as Record<string, unknown>).configured_floor = MIN_DENSITY;
  (report as Record<string, unknown>).floor_inside_gap = floorOk;
  (report as Record<string, unknown>).gap_survives_growth = gapHolds;

  if (asJson) console.log(JSON.stringify(report, null, 2));

  if (!floorOk) process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => closePool());
