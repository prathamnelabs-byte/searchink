/**
 * Graphify integration.
 *
 * WHAT GRAPHIFY IS, AND WHAT IT IS NOT (read before editing):
 * Graphify turns a folder into a knowledge graph (graph.json). Its extraction has
 * two stages: a local, deterministic AST stage for CODE files (no API key, no
 * network) and a semantic LLM stage for DOCUMENTS/PDFs/images. The CLI refuses a
 * document-only corpus with no backend key - that refusal is reported here as
 * 'blocked', never as an empty success.
 *
 * It also does NOT provide file-system watching, Drive sync, or opening files.
 * Those live in localRoots.ts / driveSearch.ts / openFile.ts, as before. Graphify
 * is used strictly for relationships: which concepts sit next to which files.
 *
 * Querying is done against the artifact Graphify wrote (graph.json), traversed in
 * process so a search does not pay a process spawn, plus the CLI's own `query`
 * for the textual context when a caller wants it.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { queryAs } from '../db.js';

export interface GraphNode {
  id: string;
  label: string;
  community?: number;
  file_type?: string;
  source_file?: string;
  source_location?: string;
  norm_label?: string;
}

export interface GraphLink {
  source: string;
  target: string;
  relation?: string;
  confidence?: string;
  context?: string;
  source_file?: string;
}

export interface GraphArtifact {
  id: string;
  root_path: string;
  artifact_dir: string;
  scope: 'code' | 'documents';
  status: 'pending' | 'building' | 'built' | 'blocked' | 'failed';
  backend: string | null;
  nodes: number;
  edges: number;
  communities: number;
  detail: string | null;
  built_at: string | null;
}

/** Roots are addressed by hash-free slugs so Windows paths never leak into dirs. */
function slugFor(rootPath: string): string {
  return rootPath.replace(/[:\\/]+/g, '_').replace(/[^A-Za-z0-9_.-]/g, '').slice(-70);
}

export function dataDir(): string {
  return process.env.PSE_DATA_DIR ?? path.resolve(process.cwd(), '.data');
}

export function artifactDirFor(rootPath: string): string {
  return path.join(dataDir(), 'graphify', slugFor(rootPath));
}

/** The CLI as installed by `uv tool install graphifyy` (also accepts a PATH hit). */
export function cliPath(): string | null {
  const exe = process.platform === 'win32' ? 'graphify.exe' : 'graphify';
  const candidates = [
    process.env.GRAPHIFY_BIN,
    path.join(os.homedir(), '.local', 'bin', exe),
    path.join(os.homedir(), '.local', 'bin', 'graphify'),
  ].filter(Boolean) as string[];
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

/** Which LLM backend Graphify would use, if any. Names only - never values. */
export function llmBackend(): { name: string; env: string } | null {
  // A local OpenAI-compatible endpoint wins: it is the honest answer, and the
  // dummy key it needs would otherwise be reported as "openai".
  if (process.env.OPENAI_BASE_URL) {
    const local = /127\.0\.0\.1|localhost|::1/.test(process.env.OPENAI_BASE_URL);
    return local
      ? { name: 'local model (Ollama)', env: 'OPENAI_BASE_URL (this machine)' }
      : { name: 'openai-compatible', env: 'OPENAI_BASE_URL (self-hosted)' };
  }
  const keys: Array<[string, string]> = [
    ['gemini', 'GEMINI_API_KEY'], ['gemini', 'GOOGLE_API_KEY'],
    ['kimi', 'MOONSHOT_API_KEY'], ['claude', 'ANTHROPIC_API_KEY'],
    ['openai', 'OPENAI_API_KEY'], ['deepseek', 'DEEPSEEK_API_KEY'],
  ];
  for (const [name, env] of keys) if (process.env[env]) return { name, env };
  return null;
}

function run(cmd: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}) {
  return new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, windowsHide: true, shell: false });
    let out = '', err = '';
    const t = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, opts.timeoutMs ?? 15 * 60 * 1000);
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out, err: err + String(e) }); });
    child.on('close', (code) => { clearTimeout(t); resolve({ code: code ?? -1, out, err }); });
  });
}

export async function version(): Promise<string | null> {
  const cli = cliPath();
  if (!cli) return null;
  const r = await run(cli, ['--version'], { timeoutMs: 60000 });
  const m = (r.out + r.err).match(/graphify\s+([\d.]+)/i);
  return m?.[1] ?? null;
}

/**
 * Where Graphify actually leaves the graph. `graphify extract <root> --out DIR`
 * writes DIR/graphify-out/graph.json (its own docs say so), so the artifact dir
 * is the parent and the graph lives one level down.
 */
export function graphFileIn(artifactDir: string): string {
  const direct = path.join(artifactDir, 'graph.json');
  return existsSync(direct) ? direct : path.join(artifactDir, 'graphify-out', 'graph.json');
}

/** Parse a written graph.json. Cached per artifact mtime - these can be large. */
const graphCache = new Map<string, { mtime: number; nodes: GraphNode[]; links: GraphLink[] }>();

export function readGraph(artifactDir: string): { nodes: GraphNode[]; links: GraphLink[] } | null {
  const file = graphFileIn(artifactDir);
  if (!existsSync(file)) return null;
  const mtime = statSync(file).mtimeMs;
  const hit = graphCache.get(artifactDir);
  if (hit && hit.mtime === mtime) return { nodes: hit.nodes, links: hit.links };
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { nodes?: GraphNode[]; links?: GraphLink[]; edges?: GraphLink[] };
    const nodes = raw.nodes ?? [];
    const links = raw.links ?? raw.edges ?? [];
    graphCache.set(artifactDir, { mtime, nodes, links });
    return { nodes, links };
  } catch {
    return null;
  }
}

export async function listArtifacts(tenantId: string): Promise<GraphArtifact[]> {
  const r = await queryAs<GraphArtifact>(
    tenantId,
    `SELECT id::text, root_path, artifact_dir, scope, status, backend, nodes, edges, communities, detail,
            to_char(built_at, 'YYYY-MM-DD HH24:MI:SS') AS built_at
       FROM graph_artifacts WHERE tenant_id = $1 ORDER BY built_at DESC NULLS LAST, root_path`,
    [tenantId],
  );
  return r.rows;
}

async function upsert(input: {
  tenantId: string; rootPath: string; artifactDir: string; scope: 'code' | 'documents';
  status: GraphArtifact['status']; backend: string | null; nodes?: number; edges?: number;
  communities?: number; detail?: string | null; seconds?: number | null;
}): Promise<void> {
  await queryAs(
    input.tenantId,
    `INSERT INTO graph_artifacts (tenant_id, root_path, artifact_dir, scope, status, backend, nodes, edges, communities, detail, built_at, built_seconds)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, CASE WHEN $5 = 'built' THEN now() ELSE NULL END, $11)
     ON CONFLICT (tenant_id, root_path) DO UPDATE SET
       artifact_dir = EXCLUDED.artifact_dir, scope = EXCLUDED.scope, status = EXCLUDED.status,
       backend = EXCLUDED.backend, nodes = EXCLUDED.nodes, edges = EXCLUDED.edges,
       communities = EXCLUDED.communities, detail = EXCLUDED.detail,
       built_at = CASE WHEN EXCLUDED.status = 'built' THEN now() ELSE graph_artifacts.built_at END,
       built_seconds = EXCLUDED.built_seconds`,
    [
      input.tenantId, input.rootPath, input.artifactDir, input.scope, input.status,
      input.backend, input.nodes ?? 0, input.edges ?? 0, input.communities ?? 0,
      input.detail ?? null, input.seconds ?? null,
    ],
  );
}

/**
 * Extract one root. Code scope is local and key-free; document scope needs a
 * backend and is reported as blocked when none is configured, with the exact
 * env var names the CLI expects.
 */
export async function buildRoot(input: {
  tenantId: string; rootPath: string; scope: 'code' | 'documents';
}): Promise<GraphArtifact['status']> {
  const cli = cliPath();
  const artifactDir = artifactDirFor(input.rootPath);
  if (!cli) {
    await upsert({
      tenantId: input.tenantId, rootPath: input.rootPath, artifactDir, scope: input.scope,
      status: 'blocked', backend: null,
      detail: 'graphify CLI not found - install with: uv tool install graphifyy',
    });
    return 'blocked';
  }
  const backend = llmBackend();
  if (input.scope === 'documents' && !backend) {
    await upsert({
      tenantId: input.tenantId, rootPath: input.rootPath, artifactDir, scope: input.scope,
      status: 'blocked', backend: null,
      detail: 'document extraction needs an LLM backend: set GEMINI_API_KEY / OPENAI_API_KEY / '
        + 'ANTHROPIC_API_KEY / MOONSHOT_API_KEY / DEEPSEEK_API_KEY, or OPENAI_BASE_URL for a '
        + 'self-hosted OpenAI-compatible server (Graphify cannot parse document semantics locally)',
    });
    return 'blocked';
  }

  mkdirSync(artifactDir, { recursive: true });
  await upsert({
    tenantId: input.tenantId, rootPath: input.rootPath, artifactDir, scope: input.scope,
    status: 'building', backend: backend ? `${backend.name} (${backend.env})` : 'none (local AST)',
  });

  const args = ['extract', input.rootPath, '--out', artifactDir, '--no-cluster'];
  if (input.scope === 'code') args.push('--code-only');
  const started = Date.now();
  const r = await run(cli, args, { cwd: input.rootPath, timeoutMs: 30 * 60 * 1000 });
  const seconds = (Date.now() - started) / 1000;
  const text = (r.out + '\n' + r.err).trim();

  // the CLI exits 0 in some blocked paths, so the text is evidence too
  if (/needs an API key|Set GEMINI_API_KEY|no API key/i.test(text) && input.scope === 'documents') {
    await upsert({
      tenantId: input.tenantId, rootPath: input.rootPath, artifactDir, scope: input.scope,
      status: 'blocked', backend: backend ? backend.env : null,
      detail: text.split('\n').slice(-3).join(' ').slice(0, 400), seconds,
    });
    return 'blocked';
  }

  const g = readGraph(artifactDir);
  if (r.code !== 0 || !g) {
    await upsert({
      tenantId: input.tenantId, rootPath: input.rootPath, artifactDir, scope: input.scope,
      status: 'failed', backend: backend ? backend.name : 'none (local AST)',
      detail: (text || 'no output').slice(-400), seconds,
    });
    return 'failed';
  }

  const communities = new Set(g.nodes.map((n) => n.community).filter((c) => c !== undefined)).size;
  await upsert({
    tenantId: input.tenantId, rootPath: input.rootPath, artifactDir, scope: input.scope,
    status: 'built', backend: backend ? `${backend.name} (${backend.env})` : 'none (local AST)',
    nodes: g.nodes.length, edges: g.links.length, communities,
    detail: null, seconds,
  });
  return 'built';
}

/** Extraction runs in the background: the UI stays responsive on big folders. */
export function buildRootInBackground(input: {
  tenantId: string; rootPath: string; scope: 'code' | 'documents';
}): void {
  void buildRoot(input).catch(() => undefined);
}

// ------------------------------------------------------------------ query side

/** Tokenise a query the same way for both matching and scoring. */
function terms(q: string): string[] {
  return q.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2);
}

/**
 * BFS over the artifact graph for the query terms.
 *
 * Deliberately deterministic and local: no LLM, no network. Nodes whose label
 * matches a query term seed the traversal; their neighbours one hop away become
 * the "related concepts", and every node's source_file is a real file, which is
 * what lets a caller map graph hits back onto indexed documents.
 */
export function traverse(input: {
  artifactDir: string; q: string; hops?: number;
}): { seeds: GraphNode[]; related: GraphNode[]; viaSeed: Map<string, string[]> } {
  const g = readGraph(input.artifactDir);
  if (!g) return { seeds: [], related: [], viaSeed: new Map() };
  const t = terms(input.q);
  if (!t.length) return { seeds: [], related: [], viaSeed: new Map() };

  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const seeds = g.nodes.filter((n) => {
    const label = (n.label ?? '').toLowerCase();
    const norm = (n.norm_label ?? '').toLowerCase();
    return t.some((x) => label.includes(x) || norm.includes(x));
  }).slice(0, 40);

  const adj = new Map<string, string[]>();
  for (const l of g.links) {
    if (!adj.has(l.source)) adj.set(l.source, []);
    if (!adj.has(l.target)) adj.set(l.target, []);
    adj.get(l.source)!.push(l.target);
    adj.get(l.target)!.push(l.source);
  }

  const hops = input.hops ?? 1;
  const seen = new Set(seeds.map((s) => s.id));
  let frontier = seeds.map((s) => s.id);
  const viaSeed = new Map<string, string[]>();
  for (const s of seeds) viaSeed.set(s.id, [s.label]);
  for (let h = 0; h < hops; h++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const nb of adj.get(id) ?? []) {
        if (seen.has(nb)) continue;
        seen.add(nb);
        next.push(nb);
        const owners = viaSeed.get(id) ?? [];
        viaSeed.set(nb, [...new Set([...(viaSeed.get(nb) ?? []), ...owners])].slice(0, 3));
      }
    }
    frontier = next;
  }
  const related = [...seen].filter((id) => !seeds.some((s) => s.id === id))
    .map((id) => byId.get(id))
    .filter((n): n is GraphNode => Boolean(n))
    .slice(0, 120);
  return { seeds, related, viaSeed };
}

export interface GraphHit {
  file: string;              // source_file, relative to the extraction root
  score: number;
  concepts: string[];        // why it surfaced
}

/**
 * Graph arm of the hybrid search: which files does the graph associate with this
 * query, and through which concepts. Ranks by how many query terms the concept
 * chain covers, then by how close the file sits to the seed.
 */
export async function queryFiles(input: {
  tenantId: string; q: string; limit?: number;
}): Promise<{ hits: GraphHit[]; concepts: string[]; artifacts: number }> {
  const artifacts = await listArtifacts(input.tenantId);
  const built = artifacts.filter((a) => a.status === 'built');
  if (!built.length) return { hits: [], concepts: [], artifacts: 0 };

  const t = terms(input.q);
  const byFile = new Map<string, { score: number; concepts: Set<string> }>();
  const allConcepts = new Set<string>();

  for (const a of built) {
    const { seeds, related, viaSeed } = traverse({ artifactDir: a.artifact_dir, q: input.q, hops: 1 });
    const pool: Array<{ n: GraphNode; seed: boolean }> = [
      ...seeds.map((n) => ({ n, seed: true })),
      ...related.map((n) => ({ n, seed: false })),
    ];
    for (const { n, seed } of pool) {
      const file = n.source_file;
      if (!file) continue;
      const label = (n.label ?? '').toLowerCase();
      const covered = t.filter((x) => label.includes(x)).length;
      const score = (seed ? 3 : 1) + covered * 2 + (n.community !== undefined ? 0.25 : 0);
      const cur = byFile.get(file) ?? { score: 0, concepts: new Set<string>() };
      cur.score += score;
      for (const c of viaSeed.get(n.id) ?? []) { cur.concepts.add(c); allConcepts.add(c); }
      if (seed && n.label) cur.concepts.add(n.label);
      byFile.set(file, cur);
    }
  }

  const hits: GraphHit[] = [...byFile.entries()]
    .map(([file, v]) => ({ file, score: Number(v.score.toFixed(3)), concepts: [...v.concepts].slice(0, 4) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, input.limit ?? 12);
  return { hits, concepts: [...allConcepts].slice(0, 12), artifacts: built.length };
}

/** Neighbours of a file: the concepts and the other files they connect to. */
export function relatedTo(input: { artifactDir: string; file: string }): { concepts: GraphNode[]; files: GraphHit[] } {
  const g = readGraph(input.artifactDir);
  if (!g) return { concepts: [], files: [] };
  const target = input.file.replace(/\\/g, '/').toLowerCase();
  const mine = g.nodes.filter((n) => (n.source_file ?? '').replace(/\\/g, '/').toLowerCase().endsWith(target));
  if (!mine.length) return { concepts: [], files: [] };
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const adj = new Map<string, string[]>();
  for (const l of g.links) {
    if (!adj.has(l.source)) adj.set(l.source, []);
    if (!adj.has(l.target)) adj.set(l.target, []);
    adj.get(l.source)!.push(l.target);
    adj.get(l.target)!.push(l.source);
  }
  const concepts: GraphNode[] = [];
  const files = new Map<string, { score: number; concepts: Set<string> }>();
  for (const n of mine) {
    for (const nb of adj.get(n.id) ?? []) {
      const node = byId.get(nb);
      if (!node) continue;
      concepts.push(node);
      const f = node.source_file;
      if (f) {
        const cur = files.get(f) ?? { score: 0, concepts: new Set<string>() };
        cur.score += 1;
        cur.concepts.add(node.label);
        files.set(f, cur);
      }
    }
  }
  return {
    concepts: concepts.slice(0, 12),
    files: [...files.entries()].map(([file, v]) => ({ file, score: v.score, concepts: [...v.concepts].slice(0, 4) }))
      .sort((a, b) => b.score - a.score).slice(0, 8),
  };
}

/** The CLI's own textual traversal - the same algorithm, rendered as context. */
export async function cliQuery(artifactDir: string, q: string): Promise<string | null> {
  const cli = cliPath();
  const graph = graphFileIn(artifactDir);
  if (!cli || !existsSync(graph)) return null;
  const r = await run(cli, ['query', q, '--graph', graph, '--budget', '900'], { timeoutMs: 60000 });
  const text = (r.out || r.err).trim();
  return text ? text.slice(0, 4000) : null;
}

export async function statusFor(tenantId: string) {
  const [artifacts, v] = await Promise.all([listArtifacts(tenantId), version()]);
  const backend = llmBackend();
  return {
    cli: { found: Boolean(cliPath()), path: cliPath(), version: v },
    llm_backend: backend ? { name: backend.name, env: backend.env } : null,
    document_scope_ready: Boolean(backend),
    artifacts,
    totals: {
      built: artifacts.filter((a) => a.status === 'built').length,
      nodes: artifacts.reduce((s, a) => s + a.nodes, 0),
      edges: artifacts.reduce((s, a) => s + a.edges, 0),
      last_built_at: artifacts.map((a) => a.built_at).filter(Boolean).sort().pop() ?? null,
    },
  };
}
