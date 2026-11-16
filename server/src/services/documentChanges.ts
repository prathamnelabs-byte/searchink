/**
 * Change tracking for connected sources.
 *
 * The previous tracker compared only `content_hash`, and only for documents
 * explicitly linked to a change document. A renamed file kept its bytes, so the
 * hash never moved and the rename produced no entry at all; a moved file looked
 * like an unrelated deletion. Renames and moves are exactly what this has to
 * show, so it diffs title, path, content and status against a per-document
 * snapshot on every indexing pass.
 */
import { queryAs } from '../db.js';

export interface DocumentChange {
  id: string;
  document_id: string;
  title: string | null;
  field: string;
  kind: string;
  old_value: string | null;
  new_value: string | null;
  detected_at: string;
}

export interface CaptureResult {
  detected: number;
  baselined: boolean;
  by_kind: Record<string, number>;
}

const JOURNAL_INSERT = `
  INSERT INTO document_changes (tenant_id, document_id, field, old_value, new_value, kind)
`;

/**
 * Record every difference since the last snapshot.
 *
 * All the comparison happens in SQL: the corpus is tens of thousands of rows,
 * and pulling them into Node to compare field by field would stall the event
 * loop that serves search.
 */
export async function captureDocumentChanges(tenantId: string): Promise<CaptureResult> {
  const counted = await queryAs<{ n: string }>(
    tenantId,
    'SELECT count(*)::text AS n FROM document_snapshots WHERE tenant_id = $1',
    [tenantId],
  );
  const existing = Number(counted.rows[0]?.n ?? '0');

  // The first pass records what is already there. Calling that a change would
  // report forty thousand "new files" that nobody added.
  if (existing === 0) {
    await queryAs(
      tenantId,
      `INSERT INTO document_snapshots (tenant_id, document_id, title, path, content_hash, status)
       SELECT tenant_id, id, title, path, content_hash, status
         FROM documents
        WHERE tenant_id = $1 AND status = 'indexed'
       ON CONFLICT (tenant_id, document_id) DO NOTHING`,
      [tenantId],
    );
    return { detected: 0, baselined: true, by_kind: {} };
  }

  const diffs: Array<{ field: string; kind: string; sql: string }> = [
    {
      field: 'title',
      kind: 'renamed',
      sql: `${JOURNAL_INSERT}
        SELECT d.tenant_id, d.id, 'title', s.title, d.title, 'renamed'
          FROM documents d
          JOIN document_snapshots s
            ON s.tenant_id = d.tenant_id AND s.document_id = d.id
         WHERE d.tenant_id = $1 AND d.status = 'indexed'
           AND d.title IS DISTINCT FROM s.title`,
    },
    {
      field: 'path',
      kind: 'moved',
      sql: `${JOURNAL_INSERT}
        SELECT d.tenant_id, d.id, 'path', s.path, d.path, 'moved'
          FROM documents d
          JOIN document_snapshots s
            ON s.tenant_id = d.tenant_id AND s.document_id = d.id
         WHERE d.tenant_id = $1 AND d.status = 'indexed'
           AND d.path IS DISTINCT FROM s.path`,
    },
    {
      field: 'content_hash',
      kind: 'edited',
      sql: `${JOURNAL_INSERT}
        SELECT d.tenant_id, d.id, 'content_hash', s.content_hash, d.content_hash, 'edited'
          FROM documents d
          JOIN document_snapshots s
            ON s.tenant_id = d.tenant_id AND s.document_id = d.id
         WHERE d.tenant_id = $1 AND d.status = 'indexed'
           AND d.content_hash IS DISTINCT FROM s.content_hash`,
    },
    {
      field: 'document',
      kind: 'added',
      sql: `${JOURNAL_INSERT}
        SELECT d.tenant_id, d.id, 'document', NULL, d.title, 'added'
          FROM documents d
          LEFT JOIN document_snapshots s
            ON s.tenant_id = d.tenant_id AND s.document_id = d.id
         WHERE d.tenant_id = $1 AND d.status = 'indexed'
           AND s.document_id IS NULL`,
    },
    {
      field: 'document',
      kind: 'removed',
      sql: `${JOURNAL_INSERT}
        SELECT s.tenant_id, s.document_id, 'document', s.title, NULL, 'removed'
          FROM document_snapshots s
          LEFT JOIN documents d
            ON d.id = s.document_id AND d.tenant_id = s.tenant_id
         WHERE s.tenant_id = $1
           AND (d.id IS NULL OR d.status <> 'indexed')`,
    },
  ];

  // Highest journal id before this pass, so the reconciliation below can remove
  // exactly the rows this pass wrote and nothing older.
  const before = await queryAs<{ m: string }>(
    tenantId, 'SELECT coalesce(max(id), 0)::text AS m FROM document_changes WHERE tenant_id = $1', [tenantId]);
  const startId = Number(before.rows[0]?.m ?? '0');

  let detected = 0;
  const by_kind: Record<string, number> = {};
  // Snapshot is read for the diff and rewritten only afterwards, so a file that
  // was renamed and edited in the same pass reports both, not just the last one.
  for (const item of diffs) {
    const res = await queryAs(tenantId, item.sql, [tenantId]);
    const n = res.rowCount ?? 0;
    if (n) {
      detected += n;
      by_kind[item.kind] = (by_kind[item.kind] ?? 0) + n;
    }
  }

  // The scanner matches files by path, so renaming a file on disk looks like a
  // deletion plus an unrelated new file. Pair those by content hash and rewrite
  // the journal, otherwise the tracker reports two events and never a rename.
  const pairs = await queryAs<{
    old_id: string; old_title: string | null; old_path: string | null;
    new_id: string; new_title: string | null; new_path: string | null;
  }>(
    tenantId,
    `SELECT s.document_id AS old_id, s.title AS old_title, s.path AS old_path,
            d.id AS new_id, d.title AS new_title, d.path AS new_path
       FROM document_snapshots s
       JOIN documents d
         ON d.tenant_id = s.tenant_id
        AND d.status = 'indexed'
        AND d.content_hash IS NOT NULL
        AND d.content_hash = s.content_hash
       LEFT JOIN document_snapshots seen
         ON seen.tenant_id = d.tenant_id AND seen.document_id = d.id
       LEFT JOIN documents gone
         ON gone.id = s.document_id AND gone.tenant_id = s.tenant_id
      WHERE s.tenant_id = $1
        AND seen.document_id IS NULL
        AND (gone.id IS NULL OR gone.status <> 'indexed')`,
    [tenantId],
  );

  for (const pair of pairs.rows) {
    const events: Array<[string, string | null, string | null]> = [];
    if ((pair.old_title ?? '') !== (pair.new_title ?? '')) {
      events.push(['title', pair.old_title, pair.new_title]);
    }
    if ((pair.old_path ?? '') !== (pair.new_path ?? '')) {
      events.push(['path', pair.old_path, pair.new_path]);
    }
    if (!events.length) events.push(['document', pair.old_title, pair.new_title]);
    for (const [field, oldValue, newValue] of events) {
      await queryAs(
        tenantId,
        `INSERT INTO document_changes (tenant_id, document_id, field, old_value, new_value, kind)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [tenantId, pair.new_id, field, oldValue, newValue, field === 'path' ? 'moved' : 'renamed'],
      );
      detected++;
      const kind = field === 'path' ? 'moved' : 'renamed';
      by_kind[kind] = (by_kind[kind] ?? 0) + 1;
    }
    // Drop the deletion and the insertion this pass invented for that file.
    await queryAs(
      tenantId,
      `DELETE FROM document_changes
        WHERE tenant_id = $1 AND id > $2
          AND ((document_id = $3 AND kind = 'removed') OR (document_id = $4 AND kind = 'added'))`,
      [tenantId, startId, pair.old_id, pair.new_id],
    );
    // The new identity replaces the old snapshot, so a second pass stays quiet.
    await queryAs(
      tenantId,
      'DELETE FROM document_snapshots WHERE tenant_id = $1 AND document_id = $2',
      [tenantId, pair.old_id],
    );
  }

  await queryAs(
    tenantId,
    `INSERT INTO document_snapshots (tenant_id, document_id, title, path, content_hash, status)
     SELECT tenant_id, id, title, path, content_hash, status
       FROM documents
      WHERE tenant_id = $1 AND status = 'indexed'
     ON CONFLICT (tenant_id, document_id) DO UPDATE
       SET title = EXCLUDED.title,
           path = EXCLUDED.path,
           content_hash = EXCLUDED.content_hash,
           status = EXCLUDED.status,
           seen_at = now()`,
    [tenantId],
  );

  // Forget documents that are gone, so "removed" is reported once instead of on
  // every pass from here on.
  await queryAs(
    tenantId,
    `DELETE FROM document_snapshots
      WHERE tenant_id = $1
        AND document_id NOT IN (
          SELECT id FROM documents WHERE tenant_id = $1 AND status = 'indexed')`,
    [tenantId],
  );

  return { detected, baselined: false, by_kind };
}

export async function listDocumentChanges(
  tenantId: string,
  opts: { limit?: number; kind?: string } = {},
): Promise<DocumentChange[]> {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const kind = opts.kind && opts.kind !== 'all' ? opts.kind : null;
  const { rows } = await queryAs<DocumentChange>(
    tenantId,
    `SELECT c.id::text AS id, c.document_id, d.title, c.field, c.kind,
            c.old_value, c.new_value, c.detected_at
       FROM document_changes c
       LEFT JOIN documents d ON d.id = c.document_id AND d.tenant_id = c.tenant_id
      WHERE c.tenant_id = $1
        AND ($2::text IS NULL OR c.kind = $2::text)
      ORDER BY c.detected_at DESC, c.id DESC
      LIMIT $3`,
    [tenantId, kind, limit],
  );
  return rows;
}
