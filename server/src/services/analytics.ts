/**
 * Analytics for the visualisation layer.
 *
 * Everything here is computed from the metadata the indexer already extracted,
 * so no new extraction pass is needed and the numbers agree with what the
 * search results show. The output is deliberately shaped for drawing: the UI
 * renders bars and proportions from these arrays rather than the server
 * deciding how anything looks.
 *
 * All queries are tenant-scoped and count only documents the caller's ACL
 * allows, so an analytics chart can never reveal the existence of a document
 * the same person could not open.
 */
import { queryAs } from '../db.js';

/** The ACL gate, repeated here so analytics and search agree on visibility. */
const VISIBLE = `EXISTS (SELECT 1 FROM acl_entries a
                 WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id
                   AND a.permission IN ('read','write','admin')
                   AND a.principal = ANY($2::text[]))`;

export interface Bar {
  label: string;
  value: number;
  /** Share of the whole, 0-1, for drawing proportion bars. */
  share: number;
}

function toBars(rows: Array<{ label: string | null; value: string | number }>, total: number): Bar[] {
  return rows.map((r) => {
    const v = Number(r.value);
    return {
      label: r.label && String(r.label).trim() ? String(r.label) : 'Unclassified',
      value: v,
      share: total > 0 ? Number((v / total).toFixed(4)) : 0,
    };
  });
}

/** Headline counts plus every breakdown the dashboard charts. */
export async function corpusAnalytics(tenantId: string, principals: string[]) {
  const totals = await queryAs<{ documents: string; words: string; bytes: string; pages: string }>(
    tenantId,
    `SELECT count(*) AS documents,
            coalesce(sum(d.word_count), 0) AS words,
            coalesce(sum(d.byte_size), 0) AS bytes,
            coalesce(sum(d.page_count), 0) AS pages
       FROM documents d
      WHERE d.tenant_id = $1 AND d.status = 'indexed' AND ${VISIBLE}`,
    [tenantId, principals],
  );

  const t = totals.rows[0]!;
  const total = Number(t.documents);

  const [kinds, depts, sources, langs, authors, sizes, recent] = await Promise.all([
    queryAs<{ label: string | null; value: string }>(
      tenantId,
      `SELECT d.doc_kind AS label, count(*) AS value FROM documents d
        WHERE d.tenant_id = $1 AND d.status = 'indexed' AND ${VISIBLE}
        GROUP BY 1 ORDER BY 2 DESC LIMIT 12`,
      [tenantId, principals],
    ),
    queryAs<{ label: string | null; value: string }>(
      tenantId,
      `SELECT dep.name AS label, count(*) AS value
         FROM documents d LEFT JOIN departments dep
           ON dep.id = d.department_id AND dep.tenant_id = d.tenant_id
        WHERE d.tenant_id = $1 AND d.status = 'indexed' AND ${VISIBLE}
        GROUP BY 1 ORDER BY 2 DESC LIMIT 12`,
      [tenantId, principals],
    ),
    queryAs<{ label: string | null; value: string }>(
      tenantId,
      `SELECT d.connector AS label, count(*) AS value FROM documents d
        WHERE d.tenant_id = $1 AND d.status = 'indexed' AND ${VISIBLE}
        GROUP BY 1 ORDER BY 2 DESC LIMIT 12`,
      [tenantId, principals],
    ),
    queryAs<{ label: string | null; value: string }>(
      tenantId,
      `SELECT coalesce(upper(d.language), 'Unknown') AS label, count(*) AS value FROM documents d
        WHERE d.tenant_id = $1 AND d.status = 'indexed' AND ${VISIBLE}
        GROUP BY 1 ORDER BY 2 DESC LIMIT 8`,
      [tenantId, principals],
    ),
    queryAs<{ label: string | null; value: string }>(
      tenantId,
      `SELECT d.author AS label, count(*) AS value FROM documents d
        WHERE d.tenant_id = $1 AND d.status = 'indexed' AND d.author IS NOT NULL AND ${VISIBLE}
        GROUP BY 1 ORDER BY 2 DESC LIMIT 8`,
      [tenantId, principals],
    ),
    queryAs<{ label: string; value: string }>(
      tenantId,
      `SELECT CASE
                WHEN d.byte_size IS NULL THEN 'Unknown'
                WHEN d.byte_size < 102400 THEN 'Under 100 KB'
                WHEN d.byte_size < 1048576 THEN '100 KB - 1 MB'
                WHEN d.byte_size < 10485760 THEN '1 - 10 MB'
                ELSE 'Over 10 MB'
              END AS label,
              count(*) AS value
         FROM documents d
        WHERE d.tenant_id = $1 AND d.status = 'indexed' AND ${VISIBLE}
        GROUP BY 1 ORDER BY 1`,
      [tenantId, principals],
    ),
    // Volume over time: how much arrived in each of the last 12 months.
    queryAs<{ label: string; value: string }>(
      tenantId,
      `SELECT to_char(date_trunc('month', d.created_at), 'Mon YY') AS label,
              count(*) AS value,
              min(date_trunc('month', d.created_at)) AS sort_key
         FROM documents d
        WHERE d.tenant_id = $1 AND d.status = 'indexed' AND ${VISIBLE}
        GROUP BY 1 ORDER BY sort_key`,
      [tenantId, principals],
    ),
  ]);

  return {
    totals: {
      documents: total,
      words: Number(t.words),
      bytes: Number(t.bytes),
      pages: Number(t.pages),
      // ~200 words a minute is the usual reading-speed estimate; it is shown as
      // an approximation, never as a measurement.
      reading_minutes: Math.round(Number(t.words) / 200),
    },
    by_kind: toBars(kinds.rows, total),
    by_department: toBars(depts.rows, total),
    by_source: toBars(sources.rows, total),
    by_language: toBars(langs.rows, total),
    by_author: toBars(authors.rows, total),
    by_size: toBars(sizes.rows, total),
    timeline: toBars(recent.rows, Math.max(1, ...recent.rows.map((r) => Number(r.value)))),
  };
}

/**
 * Everything known about one document, for its detail view.
 *
 * The point of this endpoint is that a person can judge a document without
 * opening it: how long it is, how much of it was indexed, where it came from,
 * who else it relates to, and how it changed over time.
 */
export async function documentAnalytics(tenantId: string, principals: string[], documentId: string) {
  const doc = await queryAs<{
    id: string; title: string; connector: string; path: string | null;
    mime_type: string | null; doc_kind: string | null; language: string | null;
    author: string | null; word_count: number | null; page_count: number | null;
    byte_size: string | null; source_date: string | null; updated_at: string;
    status: string; department: string | null;
  }>(
    tenantId,
    `SELECT d.id, d.title, d.connector, d.path, d.mime_type, d.doc_kind, d.language,
            d.author, d.word_count, d.page_count, d.byte_size, d.source_date,
            d.updated_at, d.status, dep.name AS department
       FROM documents d
       LEFT JOIN departments dep ON dep.id = d.department_id AND dep.tenant_id = d.tenant_id
      WHERE d.tenant_id = $1 AND d.id = $3 AND ${VISIBLE}`,
    [tenantId, principals, documentId],
  );

  const row = doc.rows[0];
  if (!row) return null;

  const [chunks, related, similar] = await Promise.all([
    queryAs<{ ordinal: number; chars: number; label: string | null; token_count: number | null }>(
      tenantId,
      `SELECT ordinal, length(text) AS chars, label, token_count
         FROM chunks WHERE tenant_id = $1 AND document_id = $2 ORDER BY ordinal`,
      [tenantId, documentId],
    ),
    // Same department, most recent first - useful context around the document.
    queryAs<{ id: string; title: string; doc_kind: string | null }>(
      tenantId,
      `SELECT d2.id, d2.title, d2.doc_kind
         FROM documents d2
        WHERE d2.tenant_id = $1 AND d2.status = 'indexed' AND d2.id <> $2
          AND d2.department_id = (SELECT department_id FROM documents WHERE id = $2)
          AND EXISTS (SELECT 1 FROM acl_entries a
                       WHERE a.document_id = d2.id AND a.tenant_id = d2.tenant_id
                         AND a.permission IN ('read','write','admin')
                         AND a.principal = ANY($3::text[]))
        ORDER BY d2.updated_at DESC LIMIT 8`,
      [tenantId, documentId, principals],
    ),
    // Neighbours in the same folder - how a document sits among its siblings.
    queryAs<{ id: string; title: string }>(
      tenantId,
      `SELECT d2.id, d2.title
         FROM documents d2
        WHERE d2.tenant_id = $1 AND d2.status = 'indexed' AND d2.id <> $2
          AND d2.path IS NOT NULL AND d2.path <> $4
          AND split_part(d2.path, '/', 1) = split_part($4, '/', 1)
          AND EXISTS (SELECT 1 FROM acl_entries a
                       WHERE a.document_id = d2.id AND a.tenant_id = d2.tenant_id
                         AND a.permission IN ('read','write','admin')
                         AND a.principal = ANY($3::text[]))
        ORDER BY d2.title LIMIT 8`,
      [tenantId, documentId, principals, row.path ?? ''],
    ),
  ]);

  const chunkRows = chunks.rows;
  const totalChars = chunkRows.reduce((a, c) => a + Number(c.chars), 0);
  const labelled = chunkRows.filter((c) => c.label);

  return {
    document: {
      id: row.id,
      title: row.title,
      connector: row.connector,
      path: row.path,
      mime_type: row.mime_type,
      doc_kind: row.doc_kind,
      language: row.language ? row.language.toUpperCase() : null,
      author: row.author,
      word_count: row.word_count,
      page_count: row.page_count,
      byte_size: row.byte_size ? Number(row.byte_size) : null,
      source_date: row.source_date,
      updated_at: row.updated_at,
      status: row.status,
      department: row.department,
      reading_minutes: row.word_count ? Math.max(1, Math.round(row.word_count / 200)) : null,
    },
    index: {
      chunks: chunkRows.length,
      characters: totalChars,
      // How much of the document carries a structural label (heading, table,
      // sheet). A low share usually means the extraction was flat.
      labelled_share: chunkRows.length ? Number((labelled.length / chunkRows.length).toFixed(3)) : 0,
      labels: [...new Set(labelled.map((c) => c.label as string))].slice(0, 10),
      by_chunk: chunkRows.slice(0, 40).map((c) => ({
        ordinal: c.ordinal, chars: Number(c.chars), label: c.label,
      })),
    },
    related_department: related.rows,
    same_folder: similar.rows,
  };
}
