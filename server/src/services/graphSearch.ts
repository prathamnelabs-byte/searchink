/**
 * Retrieval from an extracted knowledge graph (Graphify).
 *
 * The graph artifact is a list of nodes (concepts, documents, symbols) and edges
 * (relations). Search over text can only reach a document through the words it
 * contains; the graph can reach it through a *concept it was filed under*.
 *
 * This module answers one question: given a query, which indexed documents do the
 * graph's nodes point at? It deliberately does no ranking of its own beyond counting
 * how many of the query's terms a node label carries — the pipeline's fusion and
 * reranker own relevance, and the ACL filter below is the only hard gate.
 *
 * Artifacts are read from disk and cached by mtime. A graph is small (tens to a few
 * thousand nodes) and changes only when a build runs, so the cache is warm for every
 * query after the first.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { queryAs } from '../db.js';

export interface GraphNodeHit {
  document_id: string;
  score: number;
  why: string;
}

interface CachedGraph {
  mtimeMs: number;
  nodes: { label: string; source_file: string }[];
}

const cache = new Map<string, CachedGraph>();

const STOP = new Set(['what', 'who', 'when', 'where', 'why', 'how', 'which', 'the', 'and', 'for',
  'with', 'from', 'about', 'this', 'that', 'these', 'those', 'does', 'did', 'was', 'were', 'are',
  'you', 'your', 'our', 'can', 'could', 'would', 'should', 'tell', 'give', 'show', 'explain', 'are']);

function terms(q: string): string[] {
  return [...new Set((q.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? []))]
    .filter((t) => !STOP.has(t))
    .slice(0, 10);
}

async function loadGraph(artifactDir: string): Promise<CachedGraph | null> {
  const file = path.join(artifactDir, 'graphify-out', 'graph.json');
  try {
    const st = await fs.stat(file);
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit;

    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as {
      nodes?: { label?: string; source_file?: string }[];
    };
    const nodes = (raw.nodes ?? [])
      .filter((n) => n.label && n.source_file)
      .map((n) => ({ label: String(n.label), source_file: String(n.source_file) }));

    const entry: CachedGraph = { mtimeMs: st.mtimeMs, nodes };
    cache.set(file, entry);
    return entry;
  } catch {
    return null;
  }
}

/**
 * Documents the graph connects to this query.
 *
 * `sources` narrows to one connector (the UI's source filter); when null every
 * indexed document is eligible. Everything is ACL-checked in SQL before it is
 * returned, so the graph cannot surface a document the caller may not read.
 */
export async function graphMatches(input: {
  tenantId: string;
  principals: string[];
  q: string;
  sources?: string[] | null;
  limit?: number;
}): Promise<GraphNodeHit[]> {
  const limit = input.limit ?? 20;
  const words = terms(input.q);
  if (!words.length) return [];

  const arts = await queryAs<{ artifact_dir: string; root_path: string }>(
    input.tenantId,
    `SELECT artifact_dir, root_path FROM graph_artifacts
      WHERE tenant_id = $1 AND status = 'built'
      ORDER BY built_at DESC NULLS LAST LIMIT 6`,
    [input.tenantId],
  ).catch(() => ({ rows: [] as { artifact_dir: string; root_path: string }[] }));
  if (!arts.rows.length) return [];

  // node label -> best score
  const byFile = new Map<string, { score: number; label: string }>();
  for (const art of arts.rows) {
    const g = await loadGraph(art.artifact_dir);
    if (!g) continue;
    for (const n of g.nodes) {
      const label = n.label.toLowerCase();
      let score = 0;
      let hit = '';
      for (const w of words) {
        if (label === w) score += 3;
        else if (label.includes(w)) score += 1;
        if (score && !hit) hit = w;
      }
      if (!score) continue;
      const key = n.source_file;
      const prev = byFile.get(key);
      if (!prev || score > prev.score) byFile.set(key, { score, label: n.label });
    }
  }
  if (!byFile.size) return [];

  const files: [string, { score: number; label: string }][] = [...byFile.entries()]
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, 40);

  // source_file is relative to the artifact's root. Documents store a path that may
  // be connector-relative (an Obsidian note is "Decisions/Pricing.md") or absolute,
  // so match on a suffix rather than equality.
  const res = await queryAs<{ id: string; path: string | null; connector: string }>(
    input.tenantId,
    `SELECT d.id::text AS id, d.path, d.connector
       FROM documents d
      WHERE d.tenant_id = $1 AND d.status = 'indexed'
        AND ($3::text[] IS NULL OR d.connector = ANY($3::text[]))
        AND EXISTS (SELECT 1 FROM unnest($2::text[]) f
                     WHERE d.path = f OR d.path LIKE '%' || f)
        AND EXISTS (SELECT 1 FROM acl_entries a
                     WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id
                       AND a.permission IN ('read','write','admin')
                       AND a.principal = ANY($4::text[]))`,
    [input.tenantId, files.map(([f]) => f), input.sources ?? null, input.principals],
  ).catch(() => ({ rows: [] as { id: string; path: string | null; connector: string }[] }));

  const out: GraphNodeHit[] = [];
  for (const row of res.rows) {
    const match = files.find(([f]) => row.path === f || (row.path ?? '').endsWith('/' + f));
    if (!match) continue;
    out.push({
      document_id: row.id,
      score: 10 + match[1].score,
      why: `related through '${match[1].label}'`,
    });
  }
  return out.slice(0, limit);
}
