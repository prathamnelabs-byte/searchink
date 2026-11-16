/**
 * Tests for fusion (1.4), intent routing (1.7) and extractive assembly.
 *
 * The Done-when lines these encode:
 *   1.4  a document ranked highly by both arms lands at the top of the fused list
 *   1.7  "summarise the Q3 review" returns an answer; "Q3 review file" returns
 *        a list
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assemble, evidenceFor, scoreText, sentenceSplit } from '../src/services/evidence.js';
import { RRF_K, reciprocalRankFusion } from '../src/services/fusion.js';
import { basenameOf, classify, folderOf, matchesBasename } from '../src/services/intent.js';

describe('reciprocal rank fusion (task 1.4)', () => {
  it('puts a document both arms ranked highly at the top', () => {
    // "shared" is 1st in one arm and 2nd in the other. "first-only" tops one arm
    // but is absent from the other, so it must not win.
    const fused = reciprocalRankFusion([
      { name: 'lexical', ids: ['first-only', 'shared', 'x'] },
      { name: 'vector', ids: ['shared', 'y', 'z'] },
    ]);
    assert.equal(fused[0]!.id, 'shared', 'the agreement of both arms must win');
    assert.equal(fused[0]!.perArm['lexical'], 2);
    assert.equal(fused[0]!.perArm['vector'], 1);
  });

  it('scores by position, not by the arms own scales', () => {
    const [a] = reciprocalRankFusion([{ name: 'lexical', ids: ['a'] }]);
    assert.equal(a!.score, 1 / (RRF_K + 1));
  });

  it('adds contributions when an arm agrees', () => {
    const both = reciprocalRankFusion([
      { name: 'lexical', ids: ['d'] },
      { name: 'vector', ids: ['d'] },
    ]);
    assert.equal(both[0]!.score, 2 / (RRF_K + 1));
  });

  it('keeps a document only one arm found', () => {
    const fused = reciprocalRankFusion([
      { name: 'lexical', ids: ['only'] },
      { name: 'vector', ids: ['other'] },
    ]);
    assert.equal(fused.length, 2);
    assert.ok(fused.some((f) => f.id === 'only'));
  });

  it('caps the output at topN', () => {
    const ids = Array.from({ length: 100 }, (_, i) => 'd' + i);
    const fused = reciprocalRankFusion([{ name: 'lexical', ids }], 40);
    assert.equal(fused.length, 40);
  });

  it('preserves order when there is a single arm', () => {
    const fused = reciprocalRankFusion([{ name: 'lexical', ids: ['a', 'b', 'c'] }]);
    assert.deepEqual(fused.map((f) => f.id), ['a', 'b', 'c']);
  });
});

describe('intent routing (task 1.7)', () => {
  it('routes "summarise the Q3 review" to an answer', () => {
    assert.equal(classify('summarise the Q3 review'), 'answer');
  });

  it('routes "Q3 review file" to a list', () => {
    assert.equal(classify('Q3 review file'), 'files');
  });

  it('routes a typed extension to a list', () => {
    assert.equal(classify('vendor pricing policy.docx'), 'files');
  });

  it('routes "where is ..." to a list', () => {
    assert.equal(classify('where is the Q3 review'), 'files');
  });

  it('routes an imperative to a list', () => {
    assert.equal(classify('show me everything about turnaround'), 'files');
    assert.equal(classify('find the incident report'), 'files');
  });

  it('routes a noun plus a relation to a list', () => {
    assert.equal(classify('documents about calibration'), 'files');
  });

  it('routes a bare question to an answer', () => {
    assert.equal(classify('what improved the turnaround'), 'answer');
    assert.equal(classify('why did latency breach'), 'answer');
  });

  it('routes to a list when the query names a real file', () => {
    assert.equal(classify('Q3_RFQ_Review', true, false), 'files');
    assert.equal(classify('anything at all', false, true), 'files');
  });

  it('resolves names against basenames, not titles', () => {
    const basenames = ['Q3_RFQ_Review.md', 'Vendor_Pricing_Policy.md'];
    assert.equal(matchesBasename('Q3_RFQ_Review.md', basenames), true);
    assert.equal(matchesBasename('q3 rfq review', basenames), true);
    assert.equal(matchesBasename('what did the review conclude', basenames), false);
    // too short to be a name
    assert.equal(matchesBasename('ab', basenames), false);
  });

  it('splits paths correctly', () => {
    assert.equal(basenameOf('Operations/FY27/Q3_RFQ_Review.md'), 'Q3_RFQ_Review.md');
    assert.equal(folderOf('Operations/FY27/Q3_RFQ_Review.md'), 'Operations/FY27');
    assert.equal(basenameOf(null), '');
  });
});

describe('extractive assembly', () => {
  const terms = [
    { t: 'turnaround', s: 1 },
    { t: 'median', s: 1 },
  ];

  it('splits sentences and drops fragments too short to quote', () => {
    const out = sentenceSplit('Too short. Median turnaround improved to 4.2 days against a target.');
    assert.equal(out.length, 1, 'the short fragment must be dropped');
    assert.match(out[0]!, /Median turnaround/);
  });

  it('scores text by the query terms it contains', () => {
    assert.ok(scoreText('median turnaround improved', terms) > 0);
    assert.equal(scoreText('unrelated filler about logistics', terms), 0);
  });

  it('returns only verbatim slices of the document', () => {
    const body = [
      'Median turnaround improved to 4.2 days against a target of 5.0 days.',
      'Unrelated sentence about the office furniture and stationery order.',
    ];
    const ev = evidenceFor(body, [], terms);
    assert.ok(ev.sentences.length >= 1);
    for (const s of ev.sentences) {
      // Every returned sentence must appear in the source, character for character.
      assert.ok(
        body.some((b) => b.includes(s.text)),
        `assembled sentence is not verbatim: ${s.text}`,
      );
    }
  });

  it('assembles an answer whose citations all resolve to a real document', () => {
    const docs = [
      { id: 'doc-1', title: 'Q3 RFQ Review' },
      { id: 'doc-2', title: 'Vendor Pricing Policy' },
    ];
    const bodies: Record<string, string[]> = {
      'doc-1': ['Median turnaround improved to 4.2 days against a target of 5.0 days.'],
      'doc-2': ['The rate card is renegotiated annually by the commercial lead.'],
    };
    const built = assemble(docs, (id) => evidenceFor(bodies[id] ?? [], [], terms), 3);

    assert.ok(built.segments.length >= 1);
    for (const seg of built.segments) {
      assert.ok(
        bodies[seg.document_id]!.some((b) => b.includes(seg.text)),
        'every segment must be verbatim from the document it cites',
      );
    }
    for (const c of built.citations) {
      assert.ok(docs.some((d) => d.id === c.document_id), 'citation must resolve');
    }
  });

  it('never repeats the same sentence twice', () => {
    const bodies = ['Median turnaround improved to 4.2 days against a target of 5.0 days.'];
    const built = assemble([{ id: 'd', title: 'T' }], () => evidenceFor(bodies, [], terms), 5);
    const texts = built.segments.map((s) => s.text);
    assert.equal(new Set(texts).size, texts.length, 'duplicate sentences must not be emitted');
  });

  it('returns nothing when no sentence carries a query term', () => {
    const built = assemble(
      [{ id: 'd', title: 'T' }],
      () => evidenceFor(['Nothing relevant is written here at all.'], [], terms),
      3,
    );
    assert.equal(built.segments.length, 0);
    assert.equal(built.citations.length, 0);
  });
});
