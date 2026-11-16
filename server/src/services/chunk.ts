/**
 * Text chunking (plan task 0.12, refined by 20.1).
 *
 * The plan's sizing: "Chunk on structure, targeting 400 to 800 tokens with
 * roughly 15 percent overlap."
 *
 * Two things matter for retrieval quality, and the first version of this file
 * got both wrong:
 *
 *   1. SIZING IS IN TOKENS, not characters. 400-800 tokens is roughly
 *      1600-3200 characters, about 4x what a character-based guess produces.
 *   2. CHUNKS FOLLOW STRUCTURE. Each heading section becomes its own chunk so
 *      that chunks.label is meaningful - the scorer's `pass` field (labelled
 *      key-points, weight 6) depends on it. Sections are NOT merged across
 *      headings: doing so leaves every chunk with one label and guts that field.
 *
 * Deliberately its own module with no database or config imports, so unit tests
 * can exercise it without a live database.
 */

/** ~4 characters per token is the usual English approximation. */
export const CHARS_PER_TOKEN = 4;

export const TARGET_TOKENS = 600;
export const MAX_TOKENS = 800;
export const MIN_TOKENS = 100;
export const OVERLAP_TOKENS = 90; // ~15% of the 600-token target

export interface Chunk {
  ordinal: number;
  kind: string;
  label: string | null;
  text: string;
  tokenCount: number;
}

export function estimateTokens(s: string): number {
  return Math.max(1, Math.round(s.length / CHARS_PER_TOKEN));
}

interface Block {
  label: string | null;
  body: string;
}

/** Split markdown into one block per heading section. */
function structuralBlocks(text: string): Block[] {
  const lines = text.split('\n');
  const blocks: Block[] = [];
  let label: string | null = null;
  let body: string[] = [];
  let sawHeading = false;

  const flush = (): void => {
    const joined = body.join('\n').trim();
    if (joined) blocks.push({ label, body: joined });
    body = [];
  };

  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      label = heading[2]!.trim();
      sawHeading = true;
    } else {
      body.push(line);
    }
  }
  flush();

  // No headings at all: split on blank-line paragraphs so we still get units.
  if (!sawHeading && blocks.length <= 1) {
    const paras = text
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (paras.length > 1) return paras.map((p) => ({ label: null, body: p }));
  }

  return blocks;
}

/** Split one oversized block into overlapping windows. */
function splitLarge(block: Block, startOrdinal: number): Chunk[] {
  const out: Chunk[] = [];
  const maxChars = MAX_TOKENS * CHARS_PER_TOKEN;
  const overlapChars = OVERLAP_TOKENS * CHARS_PER_TOKEN;

  for (let i = 0; i < block.body.length; i += maxChars - overlapChars) {
    const slice = block.body.slice(i, i + maxChars).trim();
    if (!slice) continue;
    out.push({
      ordinal: startOrdinal + out.length,
      kind: 'body',
      label: block.label,
      text: slice,
      tokenCount: estimateTokens(slice),
    });
  }
  return out;
}

/**
 * Chunk text into structure-aligned, token-sized pieces.
 *
 * One structural section becomes one chunk. A short section stays short - that
 * is the price of keeping labels meaningful, and it is the right trade for
 * retrieval precision.
 */
export function chunkText(text: string): Chunk[] {
  const normalised = text.replace(/\r\n/g, '\n').trim();
  if (!normalised) return [];

  const chunks: Chunk[] = [];
  for (const block of structuralBlocks(normalised)) {
    if (estimateTokens(block.body) > MAX_TOKENS) {
      chunks.push(...splitLarge(block, chunks.length));
    } else {
      chunks.push({
        ordinal: chunks.length,
        kind: 'body',
        label: block.label,
        text: block.body,
        tokenCount: estimateTokens(block.body),
      });
    }
  }

  // Ordinals must be contiguous from zero.
  return chunks.map((c, i) => ({ ...c, ordinal: i }));
}
