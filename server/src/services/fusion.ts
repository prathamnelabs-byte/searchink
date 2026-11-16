/**
 * Reciprocal rank fusion (plan task 1.4).
 *
 * Done when: "a document ranked highly by both arms lands at the top of the
 * fused list."
 *
 * Why RRF rather than score addition: the two arms produce scores on
 * incompatible scales. A ts_rank_cd value and a cosine distance are not
 * comparable, and normalising them against each other is guesswork. RRF uses
 * only the POSITION each arm assigned, so the scales never have to agree.
 *
 *   score(d) = sum over arms of  1 / (k + rank_arm(d))
 *
 * k dampens the influence of the very top positions; 60 is the value from the
 * original RRF paper and is what this plan assumes.
 */

export const RRF_K = 60;

export interface RankedArm {
  /** Identifies the arm, for the fusion trace. */
  name: string;
  /** Document ids in rank order, best first. */
  ids: string[];
}

export interface FusedHit {
  id: string;
  /** Fused RRF score. Comparable only within one fusion, never across queries. */
  score: number;
  /** 1-based rank this arm gave the document, when it appeared in that arm. */
  perArm: Record<string, number>;
}

/**
 * Fuse any number of ranked lists.
 *
 * `topN` caps the output: the plan specifies top 40 into the reranker.
 */
export function reciprocalRankFusion(arms: RankedArm[], topN = 40): FusedHit[] {
  const acc = new Map<string, FusedHit>();

  for (const arm of arms) {
    arm.ids.forEach((id, i) => {
      const rank = i + 1;
      let entry = acc.get(id);
      if (!entry) {
        entry = { id, score: 0, perArm: {} };
        acc.set(id, entry);
      }
      entry.score += 1 / (RRF_K + rank);
      entry.perArm[arm.name] = rank;
    });
  }

  return [...acc.values()].sort((a, b) => b.score - a.score).slice(0, topN);
}
