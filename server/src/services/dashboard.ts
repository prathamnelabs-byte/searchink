/**
 * Data behind the dashboard shell: recents, pins, suggestions, workspace summary.
 *
 * SUGGESTIONS ARE GENERATED FROM THE INDEX, NOT HARDCODED. A starter question is
 * only shown when the corpus can actually answer it, and every card carries the
 * real source hint it would search (folder + document count, or connector +
 * count). On a thin corpus the list is short - that is the honest outcome rather
 * than six impressive-looking questions that return nothing.
 */
import { queryAs } from '../db.js';
import { departmentsList } from './departments.js';

export interface RecentSearch {
  q: string;
  result_count: number;
  at: string;
}

export interface PinRow {
  id: string;
  kind: 'folder' | 'file';
  label: string;
  folder_prefix: string | null;
  document_id: string | null;
  count: number;
  title?: string | null;
  source?: string | null;
}

export interface Suggestion {
  question: string;
  hint: string;
}

/** Keep the user's own recent queries. Bounded: 50 rows per user. */
export async function recordSearchHistory(input: {
  tenantId: string;
  userId: string | null;
  q: string;
  resultCount: number;
}): Promise<void> {
  const q = input.q.trim();
  if (!q) return;
  await queryAs(
    input.tenantId,
    `INSERT INTO search_history (tenant_id, user_id, q, result_count) VALUES ($1,$2,$3,$4)`,
    [input.tenantId, input.userId, q.slice(0, 500), input.resultCount],
  );
  await queryAs(
    input.tenantId,
    `DELETE FROM search_history
      WHERE tenant_id = $1 AND id NOT IN (
        SELECT id FROM search_history WHERE tenant_id = $1 AND user_id IS NOT DISTINCT FROM $2
        ORDER BY created_at DESC LIMIT 50)`,
    [input.tenantId, input.userId],
  ).catch(() => undefined);
}

/** Newest distinct queries for this user. */
export async function recentSearches(tenantId: string, userId: string | null, limit = 8): Promise<RecentSearch[]> {
  const r = await queryAs<RecentSearch>(
    tenantId,
    `SELECT DISTINCT ON (q) q, result_count, created_at AS at
       FROM search_history
      WHERE tenant_id = $1 AND user_id IS NOT DISTINCT FROM $2
      ORDER BY q, created_at DESC`,
    [tenantId, userId],
  );
  return r.rows
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, limit);
}

export async function clearRecentSearches(tenantId: string, userId: string | null): Promise<number> {
  const r = await queryAs(
    tenantId,
    `DELETE FROM search_history WHERE tenant_id = $1 AND user_id IS NOT DISTINCT FROM $2`,
    [tenantId, userId],
  );
  return r.rowCount ?? 0;
}

export async function listPins(tenantId: string, userId: string | null): Promise<{ folders: PinRow[]; files: PinRow[] }> {
  const rows = await queryAs<PinRow>(
    tenantId,
    `SELECT p.id::text, p.kind, p.label, p.folder_prefix, p.document_id::text,
            COALESCE((SELECT count(*) FROM documents d
                       WHERE d.tenant_id = p.tenant_id AND p.folder_prefix IS NOT NULL
                         AND d.path LIKE p.folder_prefix || '%'), 0)::int AS count,
            d.title, d.connector AS source
       FROM pins p
       LEFT JOIN documents d ON d.id = p.document_id
      WHERE p.tenant_id = $1 AND p.user_id IS NOT DISTINCT FROM $2
      ORDER BY p.created_at DESC`,
    [tenantId, userId],
  );
  return {
    folders: rows.rows.filter((r) => r.kind === 'folder'),
    files: rows.rows.filter((r) => r.kind === 'file'),
  };
}

export async function addPin(input: {
  tenantId: string;
  userId: string | null;
  kind: 'folder' | 'file';
  label: string;
  folderPrefix?: string | null;
  documentId?: string | null;
}): Promise<PinRow | null> {
  const r = await queryAs<PinRow>(
    input.tenantId,
    `INSERT INTO pins (tenant_id, user_id, kind, label, folder_prefix, document_id)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (tenant_id, user_id, kind, label) DO UPDATE
       SET folder_prefix = EXCLUDED.folder_prefix, document_id = EXCLUDED.document_id
     RETURNING id::text, kind, label, folder_prefix, document_id::text, 0::int AS count`,
    [input.tenantId, input.userId, input.kind, input.label, input.folderPrefix ?? null, input.documentId ?? null],
  );
  return r.rows[0] ?? null;
}

export async function removePin(tenantId: string, userId: string | null, id: string): Promise<boolean> {
  const r = await queryAs(
    tenantId,
    `DELETE FROM pins WHERE tenant_id = $1 AND id = $2 AND user_id IS NOT DISTINCT FROM $3`,
    [tenantId, id, userId],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * Starter questions the corpus can actually answer.
 * Sources of signal: folder prefixes with real counts, connectors with counts,
 * and the most frequent capitalised terms in document titles (RFQ, Vendor, ...).
 */
export async function suggestions(tenantId: string, limit = 6): Promise<Suggestion[]> {
  const out: Suggestion[] = [];

  const folders = await queryAs<{ prefix: string; n: number }>(
    tenantId,
    `SELECT split_part(path, '/', 1) AS prefix, count(*)::int AS n
       FROM documents WHERE tenant_id = $1 AND status = 'indexed' AND path <> ''
      GROUP BY 1 HAVING count(*) > 0 ORDER BY n DESC LIMIT 4`,
    [tenantId],
  );
  const histories = await queryAs<{ connector: string; n: number }>(
    tenantId,
    `SELECT connector, count(*)::int AS n FROM documents
        WHERE tenant_id = $1 AND status = 'indexed' GROUP BY 1 ORDER BY n DESC LIMIT 4`,
    [tenantId],
  );

  for (const f of folders.rows) {
    out.push({
      question: `What does ${f.prefix} contain, and what changed most recently?`,
      hint: `${f.prefix} · ${f.n} doc${f.n === 1 ? '' : 's'}`,
    });
  }

  // terms that actually appear in the index's titles
  const titles = await queryAs<{ title: string }>(
    tenantId,
    `SELECT title FROM documents WHERE tenant_id = $1 AND status = 'indexed'
        ORDER BY source_updated_at DESC NULLS LAST LIMIT 50`,
    [tenantId],
  );
  const stop = new Set(['the', 'and', 'for', 'with', 'from', 'this', 'that', 'v1', 'v2', 'q3', 'q4', 'fy27', 'review', 'notes', 'report', 'checklist', 'policy', 'terms', 'snapshot', 'docx', 'xlsx', 'pdf', 'md']);
  const freq = new Map<string, number>();
  for (const t of titles.rows) {
    for (const w of String(t.title || '').split(/[^A-Za-z]+/)) {
      const w2 = w.trim();
      if (w2.length < 3 || stop.has(w2.toLowerCase())) continue;
      freq.set(w2, (freq.get(w2) ?? 0) + 1);
    }
  }
  const topTerms = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([w]) => w);
  const templates = [
    (w: string) => `Summarise everything about ${w}`,
    (w: string) => `Which ${w} items need attention?`,
    (w: string) => `Compare the ${w} documents`,
  ];
  topTerms.forEach((term, i) => {
    out.push({
      question: templates[i % templates.length]!(term),
      hint: `${term} · ${freq.get(term)} doc${freq.get(term) === 1 ? '' : 's'}`,
    });
  });

  for (const h of histories.rows.slice(0, 2)) {
    const label = h.connector.startsWith('local-') ? 'your local folders'
      : h.connector === 'google-drive' || h.connector === 'gdrive' ? 'Drive'
      : h.connector === 'filesystem' ? 'the sample corpus' : h.connector;
    out.push({ question: `How many documents are indexed from ${label}?`, hint: `${label} · ${h.n}` });
  }

  // de-duplicate by question, keep order
  const seen = new Set<string>();
  return out.filter((s) => (seen.has(s.question) ? false : (seen.add(s.question), true))).slice(0, limit);
}

export async function workspaceSummary(tenantId: string) {
  const t = await queryAs<{ name: string; slug: string }>(
    tenantId,
    `SELECT name, slug FROM tenants WHERE id = $1`,
    [tenantId],
  );
  const docs = await queryAs<{ connector: string; n: number }>(
    tenantId,
    `SELECT connector, count(*)::int AS n FROM documents
        WHERE tenant_id = $1 AND status = 'indexed' GROUP BY 1 ORDER BY n DESC`,
    [tenantId],
  );
  const totals = await queryAs<{ documents: number; chunks: number; searches: number }>(
    tenantId,
    `SELECT (SELECT count(*)::int FROM documents WHERE tenant_id = $1 AND status = 'indexed') AS documents,
            (SELECT count(*)::int FROM chunks c JOIN documents d ON d.id = c.document_id
              WHERE d.tenant_id = $1 AND d.status = 'indexed') AS chunks,
            (SELECT count(*)::int FROM search_history WHERE tenant_id = $1) AS searches`,
    [tenantId],
  );
  return {
    tenant: { name: t.rows[0]?.name ?? 'Workspace', slug: t.rows[0]?.slug ?? 'workspace' },
    connectors: docs.rows.map((r) => ({
      connector: r.connector,
      label: r.connector.startsWith('local-') ? r.connector.slice('local-'.length)
        : r.connector === 'gdrive' || r.connector === 'google-drive' ? 'Drive'
        : r.connector === 'filesystem' ? 'Corpus' : r.connector,
      documents: r.n,
    })),
    totals: totals.rows[0] ?? { documents: 0, chunks: 0, searches: 0 },
  };
}

/**
 * Departments the picker offers.
 *
 * Read from the assigned departments rather than path prefixes, so a document at
 * the root of a connected folder is as categorised as one in a folder named after
 * a team. The count shown is the count that will actually be searched.
 */
export async function departments(tenantId: string): Promise<{ name: string; documents: number }[]> {
  const list = await departmentsList(tenantId);
  return list.map((x) => ({ name: x.name, documents: x.documents }));
}
