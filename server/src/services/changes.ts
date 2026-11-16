/**
 * The shared change document.
 *
 * One document that watches several others and marks everything that changes
 * across them, readable by both parties. The use case is a deal, a project or
 * a handover where two sides need to agree on what changed and when without
 * comparing files by hand.
 *
 * How change is detected: the indexer already computes a content hash for
 * every document and re-computes it whenever the bytes change. Comparing the
 * current hash against the last hash this change document recorded is
 * therefore both cheap and reliable - it needs no file watching and works for
 * cloud sources as well as local ones.
 *
 * The first time a document is linked a 'baseline' entry is written. That is
 * deliberate: without it, the first real change would be indistinguishable
 * from the initial state, and "nothing has changed yet" would be ambiguous.
 */
import { randomBytes } from 'node:crypto';
import { queryAs } from '../db.js';

export interface ChangeEntry {
  id: string;
  document_id: string | null;
  document_title: string | null;
  kind: string;
  field: string | null;
  old_value: string | null;
  new_value: string | null;
  actor: string | null;
  created_at: string;
  acknowledged_at: string | null;
  acknowledged_by: string | null;
}

async function assertOwner(tenantId: string, changeId: string, userId: string): Promise<boolean> {
  const res = await queryAs<{ owner_id: string | null }>(
    tenantId,
    'SELECT owner_id FROM change_documents WHERE tenant_id = $1 AND id = $2',
    [tenantId, changeId],
  );
  const row = res.rows[0];
  return !!row && (row.owner_id === null || row.owner_id === userId);
}

export async function createChangeDocument(input: {
  tenantId: string; userId: string; title: string; note?: string; documentIds?: string[];
}) {
  const token = randomBytes(18).toString('hex');
  const res = await queryAs<{ id: string }>(
    input.tenantId,
    `INSERT INTO change_documents (tenant_id, title, owner_id, share_token, note)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [input.tenantId, input.title.slice(0, 160), input.userId, token, input.note ?? null],
  );
  const id = res.rows[0]!.id;

  // The owner is a party from the start, so "both parties" means the owner plus
  // whoever else is added - not the owner plus nothing.
  await queryAs(
    input.tenantId,
    `INSERT INTO change_parties (tenant_id, change_document_id, principal, party_role)
     VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
    [input.tenantId, id, `user:${input.userId}`],
  );

  for (const docId of input.documentIds ?? []) {
    await linkDocument(input.tenantId, id, docId);
  }
  return { id, share_token: token };
}

export async function linkDocument(tenantId: string, changeId: string, documentId: string) {
  await queryAs(
    tenantId,
    `INSERT INTO change_links (tenant_id, change_document_id, document_id)
     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [tenantId, changeId, documentId],
  );
}

export async function unlinkDocument(tenantId: string, changeId: string, documentId: string) {
  await queryAs(
    tenantId,
    'DELETE FROM change_links WHERE tenant_id = $1 AND change_document_id = $2 AND document_id = $3',
    [tenantId, changeId, documentId],
  );
}

export async function addParty(tenantId: string, changeId: string, principal: string, role = 'party') {
  await queryAs(
    tenantId,
    `INSERT INTO change_parties (tenant_id, change_document_id, principal, party_role)
     VALUES ($1, $2, $3, $4) ON CONFLICT (change_document_id, principal) DO UPDATE SET party_role = $4`,
    [tenantId, changeId, principal, role],
  );
}

/**
 * Compare every linked document against what this change document last saw and
 * record what moved. Safe to call repeatedly: a document whose hash has not
 * changed produces nothing.
 */
export async function detectChanges(tenantId: string, changeId: string): Promise<number> {
  const docs = await queryAs<{
    document_id: string; title: string; content_hash: string | null;
    word_count: number | null; doc_kind: string | null; status: string | null;
  }>(
    tenantId,
    `SELECT l.document_id, d.title, d.content_hash, d.word_count, d.doc_kind, d.status
       FROM change_links l
       JOIN documents d ON d.id = l.document_id AND d.tenant_id = l.tenant_id
      WHERE l.tenant_id = $1 AND l.change_document_id = $2`,
    [tenantId, changeId],
  );

  let written = 0;
  for (const doc of docs.rows) {
    const last = await queryAs<{ new_value: string | null; kind: string }>(
      tenantId,
      `SELECT new_value, kind FROM change_entries
        WHERE tenant_id = $1 AND change_document_id = $2 AND document_id = $3
        ORDER BY created_at DESC LIMIT 1`,
      [tenantId, changeId, doc.document_id],
    );

    const prev = last.rows[0];
    const current = doc.content_hash ?? '(none)';

    if (!prev) {
      await queryAs(
        tenantId,
        `INSERT INTO change_entries
           (tenant_id, change_document_id, document_id, kind, field, old_value, new_value, actor)
         VALUES ($1, $2, $3, 'baseline', 'content_hash', NULL, $4, 'indexer')`,
        [tenantId, changeId, doc.document_id, current],
      );
      written++;
      continue;
    }

    if (prev.kind !== 'baseline' && prev.new_value === current) continue;

    if (prev.kind === 'baseline' || prev.new_value !== current) {
      await queryAs(
        tenantId,
        `INSERT INTO change_entries
           (tenant_id, change_document_id, document_id, kind, field, old_value, new_value, actor)
         VALUES ($1, $2, $3, $4, 'content_hash', $5, $6, 'indexer')`,
        [tenantId, changeId, doc.document_id,
         prev.kind === 'baseline' ? 'first_change' : 'content_changed',
         prev.new_value, current],
      );
      written++;
    }
  }
  return written;
}

export async function listChangeDocuments(tenantId: string, userId: string) {
  const res = await queryAs<{
    id: string; title: string; share_token: string | null; created_at: string;
    documents: string; entries: string; unacknowledged: string; parties: string;
  }>(
    tenantId,
    `SELECT cd.id, cd.title, cd.share_token, cd.created_at,
            (SELECT count(*) FROM change_links l
              WHERE l.change_document_id = cd.id AND l.tenant_id = cd.tenant_id) AS documents,
            (SELECT count(*) FROM change_entries e
              WHERE e.change_document_id = cd.id AND e.tenant_id = cd.tenant_id) AS entries,
            (SELECT count(*) FROM change_entries e
              WHERE e.change_document_id = cd.id AND e.tenant_id = cd.tenant_id
                AND e.acknowledged_at IS NULL AND e.kind <> 'baseline') AS unacknowledged,
            (SELECT count(*) FROM change_parties p
              WHERE p.change_document_id = cd.id AND p.tenant_id = cd.tenant_id) AS parties
       FROM change_documents cd
      WHERE cd.tenant_id = $1
        AND (cd.owner_id = $2
             OR EXISTS (SELECT 1 FROM change_parties p
                         WHERE p.change_document_id = cd.id AND p.principal = $3))
      ORDER BY cd.updated_at DESC`,
    [tenantId, userId, `user:${userId}`],
  );

  return res.rows.map((r) => ({
    id: r.id, title: r.title, share_token: r.share_token, created_at: r.created_at,
    documents: Number(r.documents), entries: Number(r.entries),
    unacknowledged: Number(r.unacknowledged), parties: Number(r.parties),
  }));
}

export async function getChangeDocument(tenantId: string, changeId: string) {
  const head = await queryAs<{ id: string; title: string; share_token: string | null; note: string | null; created_at: string }>(
    tenantId,
    'SELECT id, title, share_token, note, created_at FROM change_documents WHERE tenant_id = $1 AND id = $2',
    [tenantId, changeId],
  );
  const doc = head.rows[0];
  if (!doc) return null;

  const [entries, docs, parties] = await Promise.all([
    queryAs<ChangeEntry & { title: string | null }>(
      tenantId,
      `SELECT e.id, e.document_id, d.title AS document_title, e.kind, e.field,
              e.old_value, e.new_value, e.actor, e.created_at,
              e.acknowledged_at, e.acknowledged_by
         FROM change_entries e
         LEFT JOIN documents d ON d.id = e.document_id AND d.tenant_id = e.tenant_id
        WHERE e.tenant_id = $1 AND e.change_document_id = $2
        ORDER BY e.created_at DESC LIMIT 200`,
      [tenantId, changeId],
    ),
    queryAs<{ id: string; title: string; doc_kind: string | null; word_count: number | null }>(
      tenantId,
      `SELECT d.id, d.title, d.doc_kind, d.word_count
         FROM change_links l
         JOIN documents d ON d.id = l.document_id AND d.tenant_id = l.tenant_id
        WHERE l.tenant_id = $1 AND l.change_document_id = $2
        ORDER BY d.title`,
      [tenantId, changeId],
    ),
    queryAs<{ principal: string; party_role: string }>(
      tenantId,
      'SELECT principal, party_role FROM change_parties WHERE tenant_id = $1 AND change_document_id = $2',
      [tenantId, changeId],
    ),
  ]);

  return {
    document: doc,
    entries: entries.rows,
    linked: docs.rows,
    parties: parties.rows,
    unacknowledged: entries.rows.filter((e) => !e.acknowledged_at && e.kind !== 'baseline').length,
  };
}

export async function acknowledgeEntry(tenantId: string, entryId: string, by: string): Promise<number> {
  const res = await queryAs(
    tenantId,
    `UPDATE change_entries SET acknowledged_at = now(), acknowledged_by = $3
      WHERE tenant_id = $1 AND id = $2 AND acknowledged_at IS NULL`,
    [tenantId, entryId, by],
  );
  return res.rowCount ?? 0;
}

/** Owner-only destructive action; refuses if the caller did not create it. */
export async function deleteChangeDocument(tenantId: string, changeId: string, userId: string): Promise<boolean> {
  if (!(await assertOwner(tenantId, changeId, userId))) return false;
  await queryAs(tenantId, 'DELETE FROM change_entries WHERE tenant_id = $1 AND change_document_id = $2', [tenantId, changeId]);
  await queryAs(tenantId, 'DELETE FROM change_links WHERE tenant_id = $1 AND change_document_id = $2', [tenantId, changeId]);
  await queryAs(tenantId, 'DELETE FROM change_parties WHERE tenant_id = $1 AND change_document_id = $2', [tenantId, changeId]);
  await queryAs(tenantId, 'DELETE FROM change_documents WHERE tenant_id = $1 AND id = $2', [tenantId, changeId]);
  return true;
}
