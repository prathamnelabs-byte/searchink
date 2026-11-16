/**
 * Ingestion (task 0.12).
 *
 * claim job -> extract text -> chunk -> upsert documents + chunks -> set status
 *
 * documents.status is the contract named in the plan:
 *   pending -> processing -> indexed | failed | deleted
 * Nothing is ever left in an in-between state without a row recording it.
 *
 * Phase 0 does not generate embeddings (that is task 1.1) and does not do
 * binary extraction for DOCX/XLSX/PDF (task 3.2). A file it cannot read as text
 * is marked `failed` with a reason rather than indexed as empty - an empty
 * document matches every query, which is worse than a missing one.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { queryAs, withTransaction } from '../db.js';
import { extractMeta } from './metadata.js';
import { chunkText } from './chunk.js';
import { extractText } from './extract.js';
import { classifyAndApply } from './departments.js';
import { objectKeyFor, objectStore } from './objectStore.js';
import { embedTexts } from './embeddings.js';
import type { SourceDocument } from './adapters/types.js';

export { chunkText } from './chunk.js';
export type { Chunk } from './chunk.js';

export function sha256(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export interface IngestResult {
  documentId: string;
  status: 'indexed' | 'failed' | 'skipped';
  chunks: number;
  /** Chunks that received an embedding in this run (task 1.1). */
  embedded?: number;
  reason?: string;
}

/**
 * Ingest one document for one tenant.
 *
 * Idempotent: an unchanged content_hash short-circuits before any chunking, and
 * the (tenant_id, connector, external_id) unique constraint means a repeat run
 * updates the existing row instead of creating a second one.
 */
export interface IngestOptions {
  /** Re-chunk even when the content hash is unchanged. Needed after a change
   *  to the chunker, where the bytes are identical but the chunks are not. */
  force?: boolean;
  /**
   * Ready-made chunks. A vault cuts notes on their headings so each chunk can
   * carry a heading path; the generic chunker has no idea a note is structured.
   */
  chunks?: import('./chunk.js').Chunk[];
}

/**
 * Mark a document as deleted because its source file is gone.
 *
 * Without this the index keeps answering with files the user deleted - the
 * watcher sees an unlink, the adapter returns null, and the row stayed 'indexed'
 * forever. Search filters on status = 'indexed', so flipping the status is enough
 * to take it out of results while keeping the audit trail intact.
 */
export async function markDocumentMissing(input: {
  tenantId: string; connector: string; relPath: string;
}): Promise<boolean> {
  const rel = input.relPath.replace(/\\/g, '/');
  const r = await queryAs(
    input.tenantId,
    `UPDATE documents SET status = 'deleted', updated_at = now()
      WHERE tenant_id = $1 AND connector = $2 AND path = $3 AND status <> 'deleted'`,
    [input.tenantId, input.connector, rel],
  );
  return (r.rowCount ?? 0) > 0;
}

/** The same idea in bulk, for a source that reports its own full file list. */
export async function markMissingExcept(input: {
  tenantId: string; connectors: string[]; keepExternalIds: string[];
}): Promise<number> {
  const r = await queryAs(
    input.tenantId,
    `UPDATE documents SET status = 'deleted', updated_at = now()
      WHERE tenant_id = $1 AND connector = ANY($2::text[]) AND status = 'indexed'
        AND NOT (external_id = ANY($3::text[]))`,
    [input.tenantId, input.connectors, input.keepExternalIds],
  );
  return r.rowCount ?? 0;
}

export async function ingestDocument(
  tenantId: string,
  connector: string,
  doc: SourceDocument,
  ownerId?: string | null,
  opts: IngestOptions = {},
): Promise<IngestResult> {
  const hash = sha256(doc.content);

  // Cheap skip: same bytes as last time means nothing to do.
  const existing = await queryAs<{ id: string; content_hash: string | null; status: string }>(
    tenantId,
    `SELECT id, content_hash, status FROM documents
      WHERE tenant_id = $1 AND connector = $2 AND external_id = $3`,
    [tenantId, connector, doc.externalId],
  );
  const prior = existing.rows[0];
  if (prior && prior.content_hash === hash && prior.status === 'indexed' && !opts.force) {
    return { documentId: prior.id, status: 'skipped', chunks: 0 };
  }

  // Task 3.1: the original bytes go to the object store and documents.object_key
  // points at them. Uploading BEFORE the row means a failed upload cannot leave
  // a document claiming to have stored bytes it did not - the reverse ordering
  // would need a compensating delete on every failure path.
  const objectKey = objectKeyFor(tenantId, connector, doc.externalId);
  await objectStore().put(objectKey, doc.content, doc.mimeType);

  // Mark as processing first, so a crash mid-ingest leaves a visible row rather
  // than a document that silently never appears.
  const upserted = await queryAs<{ id: string }>(
    tenantId,
    `INSERT INTO documents
       (tenant_id, connector, external_id, revision, title, mime_type, path,
        owner_id, content_hash, status, source_updated_at, object_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'processing',$10,$11)
     ON CONFLICT (tenant_id, connector, external_id) DO UPDATE SET
       revision = EXCLUDED.revision,
       title = EXCLUDED.title,
       mime_type = EXCLUDED.mime_type,
       path = EXCLUDED.path,
       content_hash = EXCLUDED.content_hash,
       object_key = EXCLUDED.object_key,
       status = 'processing',
       source_updated_at = EXCLUDED.source_updated_at,
       updated_at = now()
     RETURNING id`,
    [
      tenantId, connector, doc.externalId, doc.revision, doc.title, doc.mimeType,
      doc.path, ownerId ?? null, hash, doc.sourceUpdatedAt, objectKey,
    ],
  );
  const documentId = upserted.rows[0]!.id;

  // Plain-text adapters supply `text` directly; binary formats go through the
  // extractor (task 3.2). Dispatch needs the path because bytes carry no type.
  const rawText = doc.text ?? (await extractText(doc.content, doc.mimeType, doc.path));
  // Postgres rejects NUL bytes in text and PDF/Office extraction emits them, which
  // was failing 200+ real files with 'invalid byte sequence for "UTF8": 0x00'.
  // Strip NUL entirely and turn other control characters into spaces.
  const text = rawText
    ? rawText.replace(/\u0000/g, '').replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    : rawText;
  if (!text) {
    // Not every empty extraction is a fault: an image-only PDF and a .lnk
    // shortcut will never be readable, while a timeout might be. Recording
    // the reason and the kind lets the retry pass ignore the first group
    // instead of re-attempting them every cycle forever.
    const reason = `no extractor for ${doc.mimeType}`;
    const unsupported = !doc.mimeType || /octet-stream|image\/|video\/|inode/.test(doc.mimeType);
    await queryAs(
      tenantId,
      `UPDATE documents
          SET status='failed', last_error=$2, failure_kind=$3, updated_at=now()
        WHERE id = $1`,
      [documentId, reason, unsupported ? 'unsupported' : 'error'],
    );
    return { documentId, status: 'failed', chunks: 0, reason };
  }

  // Task 2.2: "log what you couldn't map". A document with no principals is
  // written restricted, and this is the line that says so.
  if (doc.principals.length === 0) {
    console.warn(
      `  RESTRICTED ${doc.externalId} - ${doc.unmappedReason ?? 'the source reported no readers'}`,
    );
  }

  const chunks = opts.chunks && opts.chunks.length ? opts.chunks : chunkText(text);
  if (chunks.length === 0) {
    await queryAs(
      tenantId,
      `UPDATE documents
          SET status='failed', last_error='extracted text was empty', failure_kind='unsupported', updated_at=now()
        WHERE id=$1`,
      [documentId],
    );
    return { documentId, status: 'failed', chunks: 0, reason: 'extracted text was empty' };
  }

  const chunkIds = await withTransaction(async (client: pg.PoolClient) => {
    // Replace chunks wholesale: ordinals shift when a document is edited, so an
    // upsert would leave stale ordinals behind.
    await client.query('DELETE FROM chunks WHERE document_id = $1', [documentId]);
    // Tasks 2.1/2.2: the ACL is replaced alongside the chunks, for the same
    // reason. Source permissions change; a grant left behind after a document
    // stops being shared is a leak, not a stale row.
    await client.query('DELETE FROM acl_entries WHERE document_id = $1', [documentId]);
    for (const principal of doc.principals) {
      await client.query(
        `INSERT INTO acl_entries (tenant_id, document_id, principal, permission, source)
         VALUES ($1, $2, $3, 'read', $4)
         ON CONFLICT (tenant_id, document_id, principal, permission) DO NOTHING`,
        [tenantId, documentId, principal, connector],
      );
    }
    const ids: string[] = [];
    for (const c of chunks) {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO chunks (tenant_id, document_id, ordinal, kind, label, text, token_count)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         RETURNING id`,
        [tenantId, documentId, c.ordinal, c.kind, c.label, c.text, c.tokenCount],
      );
      ids.push(ins.rows[0]!.id);
    }
    // Metadata: author, language, word/page count, the document's own date and
    // its coarse type. Extracted from text we already hold, so this costs about
    // a millisecond and can never fail the ingest (extractMeta swallows errors).
    const meta = extractMeta(text, doc.path || doc.title, doc.sourceUpdatedAt, doc.content?.length);
    await client.query(
      `UPDATE documents
          SET status='indexed', indexed_at=now(), updated_at=now(),
              author=$2, language=$3, word_count=$4, page_count=$5,
              byte_size=$6, source_date=$7, doc_kind=$8,
              last_error=NULL, failure_kind=NULL
        WHERE id=$1`,
      [
        documentId,
        meta.author ?? null,
        meta.language ?? null,
        meta.wordCount ?? null,
        meta.pageCount ?? null,
        meta.byteSize ?? null,
        meta.sourceDate ?? null,
        meta.docKind ?? null,
      ],
    );
    return ids;
  }, tenantId);

  // Department: the folder it lives in wins, otherwise its own words decide.
  // After the commit on purpose - a failed classification must leave an indexed
  // document, not lose the file - and it never touches a department a person
  // chose for this document.
  try {
    await classifyAndApply({ tenantId, documentId, title: doc.title, path: doc.path, text });
  } catch (err) {
    console.warn(`[ingest] department skipped for ${doc.path ?? doc.title}: ${String(err).slice(0, 120)}`);
  }

  // Task 1.1. Embedding is deliberately AFTER the commit: the chunks are the
  // durable artefact, and a provider outage must leave an indexed document with
  // un-embedded chunks (which `npm run backfill` fills in) rather than failing
  // the ingest and losing the document entirely.
  let embedded = 0;
  try {
    const vectors = await embedTexts(chunks.map((c) => c.text));
    for (let i = 0; i < chunkIds.length; i++) {
      const lit = `[${vectors[i]!.join(',')}]`;
      await queryAs(tenantId, `UPDATE chunks SET embedding = $1::vector WHERE id = $2`, [
        lit,
        chunkIds[i]!,
      ]);
      embedded += 1;
    }
  } catch (err) {
    console.warn(
      `[ingest] ${doc.path}: chunks indexed but embedding failed (${String(err).slice(0, 120)}). ` +
        `Run \`npm run backfill\` once the provider is reachable.`,
    );
  }

  return { documentId, status: 'indexed', chunks: chunks.length, embedded };
}
