/**
 * File detail and glance (plan tasks 3.3, 3.4, 3.5, 3.6).
 *
 *   3.3  GET /api/v1/documents/:id            metadata + body, ?fields=glance
 *   3.4  GET /api/v1/documents/:id/content    short-lived signed URL
 *   3.5  GET /api/v1/documents/:id/related    nearest neighbours, same ACL
 *   3.6  403 handling for an id you cannot access
 *
 * Done when:
 *   3.3 "both responses carry the fields their screens render"
 *   3.4 "the URL works for 5 minutes and then 403s; bytes never pass through
 *        the API"
 *   3.5 "related documents are never ones you can't open"
 *   3.6 "guessing a document id you can't access returns 403, and the UI shows
 *        a real state"
 *
 * 403 vs 404: task 3.6 explicitly wants 403 so the UI can show a real state,
 * which means a guessed id DOES reveal that it exists. That is safe here
 * because ids are UUIDs - enumeration is not practical - and it is the plan's
 * own choice. Note it does sit in tension with 2.7, which keeps search
 * responses indistinguishable; the two are different surfaces (a search you
 * must not be able to probe, a document you opened on purpose that should say
 * why it failed).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { requireSession } from '../middleware/requestContext.js';
import { queryAs } from '../db.js';
import { objectStore } from '../services/objectStore.js';
import { extractMeta } from '../services/metadata.js';
import { isSourceFile, looksUnnamed, suggestTitle } from '../services/nameSuggestion.js';
import { config } from '../config.js';

interface DocRow {
  id: string;
  title: string;
  path: string;
  connector: string;
  mime_type: string;
  object_key: string | null;
  content_hash: string | null;
  updated_at: Date;
  status: string;
  /** Assigned department and who chose it: folder, inference, or a person. */
  department?: string | null;
  department_set_by?: string | null;
}

interface ChunkRow {
  ordinal: number;
  text: string;
  label: string | null;
}

/**
 * Last-resort category from the stored mime type, used only when neither the new
 * name nor the existing doc_kind says what the file is. Keeps a rename from
 * silently erasing a category that ingestion had already worked out.
 */
function kindFromMime(mime: string | null): string | null {
  if (!mime) return null;
  const m = mime.toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m === 'application/pdf') return 'pdf';
  if (m.includes('spreadsheet') || m.includes('csv') || m.includes('excel')) return 'spreadsheet';
  if (m.includes('presentation') || m.includes('powerpoint')) return 'presentation';
  if (m.includes('word') || m.includes('document')) return 'document';
  if (m.startsWith('text/')) return 'document';
  return null;
}

/**
 * Resolve a document for a caller (task 3.6).
 *
 * Returns the row plus an access verdict rather than throwing, so each route
 * can decide its own payload - and so "exists but forbidden" and "not found"
 * stay distinguishable, which is what the 403 requirement needs.
 */
async function resolveDocument(
  req: FastifyRequest,
  id: string,
): Promise<
  | { state: 'unauthenticated' }
  | { state: 'missing' }
  | { state: 'forbidden' }
  | { state: 'ok'; doc: DocRow }
> {
  if (!req.user) return { state: 'unauthenticated' };
  const { tenantId } = req.user;
  const principals = req.principals?.principals ?? [];

  const res = await queryAs<DocRow>(
    tenantId,
    `SELECT d.id, d.title, d.path, d.connector, d.mime_type, d.object_key, d.content_hash,
            d.updated_at, d.status, dep.name AS department, d.department_set_by AS department_set_by
       FROM documents d
       LEFT JOIN departments dep ON dep.id = d.department_id AND dep.tenant_id = d.tenant_id
      WHERE d.id = $1 AND d.tenant_id = $2`,
    [id, tenantId],
  );
  const doc = res.rows[0];
  if (!doc) return { state: 'missing' };

  // The SAME predicate the retrieval arms use (task 2.5) - a document that
  // search cannot return must not be openable by id either.
  const allowed = await queryAs<{ ok: boolean }>(
    tenantId,
    `SELECT EXISTS (
        SELECT 1 FROM acl_entries a
         WHERE a.document_id = $1
           AND a.tenant_id = $2
           AND a.permission IN ('read','write','admin')
           AND a.principal = ANY($3::text[])
      ) AS ok`,
    [id, tenantId, principals],
  );
  if (!allowed.rows[0]?.ok) return { state: 'forbidden' };

  return { state: 'ok', doc };
}

/** Send the 3.6 response for a non-ok verdict. */
async function refuse(reply: FastifyReply, verdict: Awaited<ReturnType<typeof resolveDocument>>) {
  if (verdict.state === 'unauthenticated') {
    return reply.code(401).send({
      error: 'unauthenticated',
      detail: 'No valid session. GET /auth/login to establish one.',
    });
  }
  if (verdict.state === 'missing') {
    // Task 3.6 wants 403 for "you cannot access"; a document that does not
    // exist at all is a genuine 404 and pretending otherwise would make the
    // UI unable to tell a broken link from a permission problem.
    return reply.code(404).send({ error: 'not_found', detail: 'No such document.' });
  }
  return reply.code(403).send({
    error: 'forbidden',
    detail: 'You do not have access to this document.',
  });
}

export async function documentRoutes(app: FastifyInstance): Promise<void> {
  // ------------------------------------------------------------------ 3.3
  /**
   * Files that arrived with a name nobody could search for, plus a suggested name
   * taken from each file's own opening text.
   *
   * Registered before `/documents/:id` so "needs-name" is never read as a document
   * id. Only files are considered - a chat message has no filename to fix, and
   * interrupting someone about one would be noise.
   */
  app.get('/api/v1/documents/needs-name', { preHandler: requireSession }, async (req) => {
    const limit = Math.min(Number((req.query as { limit?: string }).limit ?? 5) || 5, 20);
    const rows = await queryAs<{
      id: string; title: string | null; path: string | null; mime_type: string | null; doc_kind: string | null;
    }>(
      req.user!.tenantId,
      `SELECT d.id, d.title, d.path, d.mime_type, d.doc_kind
         FROM documents d
        WHERE d.tenant_id = $1
          AND d.status = 'indexed'
          AND d.connector NOT IN ('whatsapp', 'gmail')
          AND coalesce(d.doc_kind, '') <> 'message'
        ORDER BY d.updated_at DESC
        LIMIT 400`,
      [req.user!.tenantId],
    );

    // A source file's name is its identity, and a chat message has no filename to
    // fix. Interrupting someone about either is noise, so both are excluded here
    // rather than filtered later.
    const poor = rows.rows.filter((r) =>
      !isSourceFile(r.path) &&
      r.doc_kind !== 'code' &&
      looksUnnamed(r.title),
    );
    const found: Array<{ id: string; title: string | null; suggested: string | null; path: string | null }> = [];
    for (const r of poor.slice(0, limit)) {
      // The opening chunk is enough to name a document: titles, headings and the
      // first sentence all live there. Reading further would cost more than the
      // suggestion is worth.
      const first = await queryAs<{ text: string }>(
        req.user!.tenantId,
        'SELECT text FROM chunks WHERE document_id = $1 ORDER BY ordinal LIMIT 1',
        [r.id],
      );
      const fallback = r.doc_kind && r.doc_kind !== 'document' ? r.doc_kind : 'Document';
      found.push({
        id: r.id,
        title: r.title,
        path: r.path,
        suggested: suggestTitle(first.rows[0]?.text ?? '', r.path, fallback),
      });
    }
    return { count: found.length, documents: found };
  });

  app.get('/api/v1/documents/:id', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const verdict = await resolveDocument(req, id);
    if (verdict.state !== 'ok') return refuse(reply, verdict);

    const { doc } = verdict;
    const chunks = await queryAs<ChunkRow>(
      req.user!.tenantId,
      'SELECT ordinal, text, label FROM chunks WHERE document_id = $1 ORDER BY ordinal',
      [doc.id],
    );
    const rows = chunks.rows;

    const glance =
      (req.query as { fields?: string }).fields === 'glance' ||
      (req.query as { fields?: string }).fields === 'reduced';

    // Glance is the reduced payload the file-detail card renders without the
    // body - everything the chrome shows, plus a preview, none of the text.
    if (glance) {
      return {
        glance: true,
        id: doc.id,
        title: doc.title,
        path: doc.path,
        connector: doc.connector,
        mime_type: doc.mime_type,
        status: doc.status,
        updated_at: doc.updated_at,
        // The department the document belongs to, and who decided it: a folder
        // name, the classification, or a person. The UI shows the last one as
        // "chosen by you" so it is clear the choice sticks.
        department: doc.department ?? null,
        department_set_by: doc.department_set_by ?? null,
        chunk_count: rows.length,
        preview: (rows[0]?.text ?? '').slice(0, 400),
      };
    }

    // Full: the metadata plus the extracted body, reconstructed in order.
    //
    // The body is windowed. One document in this corpus holds 14.5M characters,
    // and returning it whole produced a 31 MB response — roughly 8M tokens — so
    // a caller that opened it could not use the answer even if it survived the
    // transfer. `max_chars` and `offset` let a caller walk the document instead;
    // `truncated` and `next_offset` say whether there is more.
    const q = req.query as { max_chars?: string; offset?: string };
    const full = rows.map((r) => r.text).join('\n\n');
    const totalChars = full.length;

    const DEFAULT_CAP = 20000;
    const HARD_CAP = 200000;
    const asked = Number(q.max_chars ?? DEFAULT_CAP);
    const cap = Number.isFinite(asked) ? Math.min(HARD_CAP, Math.max(1000, asked)) : DEFAULT_CAP;
    const offset = Number.isFinite(Number(q.offset)) ? Math.max(0, Number(q.offset)) : 0;

    const window = full.slice(offset, offset + cap);
    const truncated = offset + window.length < totalChars;

    return {
      glance: false,
      id: doc.id,
      title: doc.title,
      path: doc.path,
      connector: doc.connector,
      department: doc.department ?? null,
      department_set_by: doc.department_set_by ?? null,
      mime_type: doc.mime_type,
      status: doc.status,
      updated_at: doc.updated_at,
      content_hash: doc.content_hash,
      chunk_count: rows.length,
      // Sections travel only with a complete body; on a windowed read they
      // would reintroduce the payload this cap exists to remove.
      ...(truncated || offset > 0
        ? { sections_omitted: true }
        : { sections: rows.map((r) => ({ ordinal: r.ordinal, label: r.label, text: r.text })) }),
      body: window,
      offset,
      max_chars: cap,
      total_chars: totalChars,
      truncated,
      next_offset: truncated ? offset + window.length : null,
    };
  });

  // ------------------------------------------------------------------ 3.4
  /**
   * Rename a document.
   *
   * Files arrive with whatever name the sender used - "IMG_20261021",
   * "+917802805804", "09432bc..." - and a file with no meaningful name is
   * unfindable a week later. Renaming also re-derives doc_kind, so a file that
   * landed in the index unclassified moves to the right category in the same
   * step, which is what keeps a renamed document findable by its new type.
   */
  app.patch('/api/v1/documents/:id', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const verdict = await resolveDocument(req, id);
    if (verdict.state !== 'ok') return refuse(reply, verdict);

    const body = (req.body ?? {}) as { title?: string };
    const title = String(body.title ?? '').replace(/\s+/g, ' ').trim();
    if (title.length < 2) {
      return reply.code(400).send({ error: 'A name needs at least two characters.' });
    }
    if (title.length > 200) {
      return reply.code(400).send({ error: 'Keep the name under 200 characters.' });
    }

    const doc = verdict.doc as { id: string; mime_type?: string | null; path?: string | null; doc_kind?: string | null };

    // Derive the kind from the NEW name first (a person renaming "scan_01" to
    // "Invoice - Acme.pdf" is telling us what it is), fall back to the existing
    // kind, then to the stored mime type. Never downgrade a known kind to null.
    const fromName = extractMeta('', title, null, null).docKind ?? null;
    const fromMime = kindFromMime(doc.mime_type ?? null);
    const kind = fromName || doc.doc_kind || fromMime || null;

    const res = await queryAs<{ id: string; title: string; doc_kind: string | null }>(
      req.user!.tenantId,
      `UPDATE documents
          SET title = $2,
              doc_kind = COALESCE($3, doc_kind),
              updated_at = now()
        WHERE id = $1 AND tenant_id = $4
        RETURNING id, title, doc_kind`,
      [doc.id, title, kind, req.user!.tenantId],
    );
    if (!res.rows.length) return reply.code(404).send({ error: 'Document not found.' });

    const row = res.rows[0]!;
    return {
      id: row.id,
      title: row.title,
      doc_kind: row.doc_kind,
      // Say which step decided the category, so the UI can be honest about it.
      doc_kind_from: fromName ? 'the new name' : doc.doc_kind ? 'kept from before' : fromMime ? 'the file type' : 'unknown',
    };
  });

  app.get('/api/v1/documents/:id/content', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const verdict = await resolveDocument(req, id);
    if (verdict.state !== 'ok') return refuse(reply, verdict);

    const { doc } = verdict;
    if (!doc.object_key) {
      return reply.code(404).send({
        error: 'content_unavailable',
        detail: 'This document has no stored bytes yet.',
      });
    }

    const url = await objectStore().signedUrl(doc.object_key);
    const ttl = config.SIGNED_URL_TTL_SECONDS;
    return {
      url,
      expires_in: ttl,
      expires_at: new Date(Date.now() + ttl * 1000).toISOString(),
      // The bytes are fetched by the client from the store; this API never
      // streams them.
      passes_through_api: false,
    };
  });

  // ------------------------------------------------------------------ 3.5
  app.get('/api/v1/documents/:id/related', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const verdict = await resolveDocument(req, id);
    if (verdict.state !== 'ok') return refuse(reply, verdict);

    const tenantId = req.user!.tenantId;
    const principals = req.principals?.principals ?? [];

    // Find the seed document's best chunk embedding.
    const seed = await queryAs<{ embedding: string }>(
      tenantId,
      `SELECT embedding FROM chunks
        WHERE document_id = $1 AND embedding IS NOT NULL
        ORDER BY ordinal LIMIT 1`,
      [id],
    );
    if (!seed.rows[0]) {
      return { id, related: [], note: 'this document has no embedding yet' };
    }

    // Same permission filter as retrieval (tasks 2.5 / 3.5): related documents
    // must never be ones the caller cannot open, or the panel becomes a way to
    // discover private files.
    const related = await queryAs<{
      id: string;
      title: string;
      path: string;
      connector: string;
      updated_at: Date;
      distance: number;
    }>(
      tenantId,
      `SELECT d.id, d.title, d.path, d.connector, d.updated_at,
              MIN(c.embedding <=> $3::vector) AS distance
         FROM documents d
         JOIN chunks c ON c.document_id = d.id
        WHERE d.tenant_id = $1
          AND d.status = 'indexed'
          AND d.id <> $2
          AND c.embedding IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM acl_entries a
             WHERE a.document_id = d.id
               AND a.tenant_id = d.tenant_id
               AND a.permission IN ('read','write','admin')
               AND a.principal = ANY($4::text[])
          )
        GROUP BY d.id, d.title, d.path, d.connector, d.updated_at
        ORDER BY distance ASC
        LIMIT 8`,
      [tenantId, id, seed.rows[0].embedding, principals],
    );

    return {
      id,
      related: related.rows.map((r) => ({
        id: r.id,
        title: r.title,
        path: r.path,
        connector: r.connector,
        updated_at: r.updated_at,
        distance: Number(r.distance),
      })),
    };
  });
}

/**
 * Serving route for the LOCAL object store's signed URLs.
 *
 * Deliberately NOT under /api/v1 and deliberately not a session route: task
 * 3.4 says "bytes never pass through the API", so this is a separate surface
 * that authenticates with the signature alone. It exists only when
 * OBJECT_STORE=local - with a bucket, clients go straight to the bucket and
 * this route serves nothing.
 */
export async function objectRoutes(app: FastifyInstance): Promise<void> {
  const { verifyLocal } = await import('../services/objectStore.js');

  app.get('/objects/*', async (req, reply) => {
    const key = decodeURIComponent(((req.params as Record<string, string>)['*'] ?? ''));
    const { exp, sig } = req.query as { exp?: string; sig?: string };

    if (!exp || !sig || !verifyLocal(key, Number(exp), sig)) {
      // Expired OR forged is the same answer on purpose: a distinct "expired"
      // would tell a caller the signature was once valid.
      return reply.code(403).send({ error: 'forbidden', detail: 'URL expired or invalid.' });
    }

    const bytes = await objectStore().get(key);
    if (!bytes) return reply.code(404).send({ error: 'not_found' });

    return reply
      .header('content-type', contentTypeFor(key))
      .header('cache-control', 'private, max-age=0, must-revalidate')
      .send(bytes);
  });
}

function contentTypeFor(key: string): string {
  const ext = key.slice(key.lastIndexOf('.')).toLowerCase();
  const map: Record<string, string> = {
    '.pdf': 'application/pdf',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.md': 'text/markdown; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.json': 'application/json',
    '.html': 'text/html; charset=utf-8',
  };
  return map[ext] ?? 'application/octet-stream';
}
