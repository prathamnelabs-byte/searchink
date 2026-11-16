/**
 * Embeddings (plan task 1.1).
 *
 * Done when: "chunks.embedding is populated and re-ingesting an unchanged file
 * makes zero embedding calls."
 *
 * The plan routes embeddings through the LiteLLM gateway. That is the
 * production path and it is implemented here as `litellm` - an ordinary
 * OpenAI-compatible /embeddings call.
 *
 * There is no gateway credential in this environment, so a `local` provider
 * runs a 768-dimension ONNX model in-process via transformers.js. It produces
 * REAL embeddings (not a stub), which is what lets tasks 1.1, 1.2 and the
 * vector arm of 1.3 be genuinely verified rather than asserted. It is selected
 * automatically only when no gateway key is configured, and it refuses to run
 * in production. Switching to the gateway is a config change, not a code change.
 *
 * Embedding CALL COUNT is exposed so the "zero calls" property can be asserted
 * rather than assumed.
 */
import { config, isProduction } from '../config.js';
import { query } from '../db.js';

export const EMBEDDING_DIMS = 768; // matches chunks.embedding vector(768)

export type ProviderName = 'litellm' | 'local';

export interface EmbeddingProvider {
  readonly name: ProviderName;
  readonly dims: number;
  embed(texts: string[]): Promise<number[][]>;
}

/** Counts provider calls, so tests can assert that caching really happens. */
export const embeddingStats = { calls: 0, texts: 0, cacheHits: 0 };

export function resetEmbeddingStats(): void {
  embeddingStats.calls = 0;
  embeddingStats.texts = 0;
  embeddingStats.cacheHits = 0;
}

// ---------------------------------------------------------------- litellm
function litellmProvider(baseUrl: string, apiKey: string, model: string): EmbeddingProvider {
  return {
    name: 'litellm',
    dims: EMBEDDING_DIMS,
    async embed(texts: string[]): Promise<number[][]> {
      embeddingStats.calls += 1;
      embeddingStats.texts += texts.length;
      const res = await fetch(`${baseUrl.replace(/\/$/, '')}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, input: texts }),
      });
      if (!res.ok) {
        throw new Error(`embedding gateway returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }
      const body = (await res.json()) as { data: { embedding: number[]; index: number }[] };
      // The API does not guarantee ordering; index is authoritative.
      const out = new Array<number[]>(texts.length);
      for (const d of body.data) out[d.index] = d.embedding;
      return out;
    },
  };
}

// ---------------------------------------------------------------- local (dev)
let localPipe: unknown = null;

function localProvider(model: string): EmbeddingProvider {
  if (isProduction) {
    throw new Error(
      'The local embedding provider refuses to run with NODE_ENV=production. ' +
        'Configure LITELLM_BASE_URL and LITELLM_API_KEY.',
    );
  }
  return {
    name: 'local',
    dims: EMBEDDING_DIMS,
    async embed(texts: string[]): Promise<number[][]> {
      embeddingStats.calls += 1;
      embeddingStats.texts += texts.length;
      if (!localPipe) {
        const m = (await import('@huggingface/transformers')) as {
          pipeline: (task: string, model: string, opts?: unknown) => Promise<unknown>;
        };
        localPipe = await m.pipeline('feature-extraction', model, { dtype: 'q8' });
      }
      const pipe = localPipe as (
        input: string[],
        opts: unknown,
      ) => Promise<{ dims: number[]; data: Float32Array; tolist: () => number[][] }>;

      const out = await pipe(texts, { pooling: 'mean', normalize: true });
      const rows = out.tolist();
      const dims = rows[0]?.length ?? 0;
      if (dims !== EMBEDDING_DIMS) {
        throw new Error(`local model returned ${dims} dims, schema expects ${EMBEDDING_DIMS}`);
      }
      return rows;
    },
  };
}

// ---------------------------------------------------------------- selection
export function getProvider(): EmbeddingProvider {
  const base = process.env.LITELLM_BASE_URL;
  const key = process.env.LITELLM_API_KEY;
  if (base && key) {
    return litellmProvider(base, key, process.env.EMBEDDING_MODEL ?? 'text-embedding-3-small');
  }
  return localProvider(process.env.LOCAL_EMBEDDING_MODEL ?? 'Xenova/bge-base-en-v1.5');
}

export function providerName(): ProviderName {
  return process.env.LITELLM_BASE_URL && process.env.LITELLM_API_KEY ? 'litellm' : 'local';
}

// ---------------------------------------------------------------- batching + retry
const BATCH_SIZE = Number(process.env.EMBEDDING_BATCH_SIZE ?? 16);
const MAX_RETRIES = 4;

async function withRetry<T>(fn: () => Promise<T>, label: string): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === MAX_RETRIES) break;
      const wait = Math.min(8000, 250 * 2 ** attempt);
      console.warn(`[embeddings] ${label} failed (attempt ${attempt + 1}): ${String(err).slice(0, 120)}; retrying in ${wait}ms`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw lastErr;
}

/** In-process memo keyed by chunk text. Avoids re-embedding identical text
 *  inside one run. Cross-run caching is handled by the content-hash skip in
 *  ingestDocument, which needs no extra table. */
const memo = new Map<string, number[]>();

/** Embed a list of texts in batches, with retry. */
export async function embedTexts(texts: string[]): Promise<number[][]> {
  const provider = getProvider();
  const out = new Array<number[]>(texts.length);

  const needIdx: number[] = [];
  texts.forEach((t, i) => {
    const hit = memo.get(t);
    if (hit) {
      out[i] = hit;
      embeddingStats.cacheHits += 1;
    } else {
      needIdx.push(i);
    }
  });

  for (let b = 0; b < needIdx.length; b += BATCH_SIZE) {
    const slice = needIdx.slice(b, b + BATCH_SIZE);
    const batch = slice.map((i) => texts[i]!);
    const vectors = await withRetry(() => provider.embed(batch), `batch of ${batch.length}`);
    slice.forEach((origIdx, k) => {
      const v = vectors[k]!;
      out[origIdx] = v;
      memo.set(texts[origIdx]!, v);
    });
  }

  return out;
}

// ---------------------------------------------------------------- backfill
export interface BackfillResult {
  chunksEmbedded: number;
  batches: number;
  provider: ProviderName;
}

/**
 * Fill in embeddings for every chunk that has none (task 1.2's "backfill").
 *
 * Idempotent: chunks that already have an embedding are skipped, so a second
 * run performs no provider calls at all.
 */
export async function backfillEmbeddings(tenantId?: string, limit = 5000): Promise<BackfillResult> {
  const provider = getProvider();
  const before = { ...embeddingStats };

  const rows = await query<{ id: string; text: string }>(
    `SELECT id, text
       FROM chunks
      WHERE embedding IS NULL
        AND ($1::uuid IS NULL OR tenant_id = $1)
      ORDER BY id
      LIMIT $2`,
    [tenantId ?? null, limit],
  );

  if (!rows.rows.length) {
    return { chunksEmbedded: 0, batches: 0, provider: provider.name };
  }

  const texts = rows.rows.map((r) => r.text);
  const vectors = await embedTexts(texts);

  // pgvector accepts the textual form '[1,2,3]'.
  for (let i = 0; i < rows.rows.length; i++) {
    const lit = `[${vectors[i]!.join(',')}]`;
    await query(`UPDATE chunks SET embedding = $1::vector WHERE id = $2`, [lit, rows.rows[i]!.id]);
  }

  return {
    chunksEmbedded: rows.rows.length,
    batches: embeddingStats.calls - before.calls,
    provider: provider.name,
  };
}

export { config };
