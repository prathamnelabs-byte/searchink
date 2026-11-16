/**
 * Obsidian integration.
 *
 * A vault is a folder of markdown files, so the indexing half is already
 * solved - the existing filesystem adapter reads .md and the extractor turns
 * it into searchable text. What a vault has that a folder does not is
 * structure: `[[wiki links]]` between notes, `#tags`, and folders that mean
 * something.
 *
 * That structure is parsed from the passages the indexer already stored rather
 * than from a second pass over the disk. Two consequences worth knowing:
 * the graph always agrees with what is actually searchable, and a note that
 * failed to index does not appear in the graph pretending it succeeded.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { queryAs } from '../db.js';
import { addLocalRoot, listSources } from './localRoots.js';

export interface VaultInfo {
  path: string;
  valid: boolean;
  notes: number;
  reason?: string;
}

/** Is this a directory that looks like an Obsidian vault? */
export async function detectVault(vaultPath: string): Promise<VaultInfo> {
  try {
    const st = await fs.stat(vaultPath);
    if (!st.isDirectory()) return { path: vaultPath, valid: false, notes: 0, reason: 'not a directory' };
  } catch {
    return { path: vaultPath, valid: false, notes: 0, reason: 'path does not exist' };
  }

  let notes = 0;
  let hasConfig = false;
  try {
    const entries = await fs.readdir(vaultPath, { withFileTypes: true });
    hasConfig = entries.some((e) => e.isDirectory() && e.name === '.obsidian');
    for (const e of entries) {
      if (e.isFile() && e.name.toLowerCase().endsWith('.md')) notes++;
      if (e.isDirectory() && !e.name.startsWith('.')) {
        const sub = await fs.readdir(path.join(vaultPath, e.name)).catch(() => [] as string[]);
        notes += sub.filter((f) => f.toLowerCase().endsWith('.md')).length;
      }
    }
  } catch {
    // unreadable folder: report what we have rather than failing the request
  }

  return {
    path: vaultPath,
    valid: true,
    notes,
    reason: hasConfig ? undefined : 'no .obsidian folder found - this may be a plain markdown folder',
  };
}

/** Register a vault as a source, so its notes are indexed like anything else. */
export async function registerVault(input: {
  tenantId: string; userId: string; vaultPath: string; label?: string;
}) {
  const info = await detectVault(input.vaultPath);
  if (!info.valid) return { ok: false, error: info.reason ?? 'invalid vault path', info };

  const existing = await listSources(input.tenantId);
  if (existing.some((s: { root_path: string | null }) => path.resolve(s.root_path ?? '') === path.resolve(input.vaultPath))) {
    return { ok: false, error: 'this vault is already connected', info };
  }

  const created = await addLocalRoot({
    tenantId: input.tenantId,
    ownerId: input.userId,
    label: input.label?.trim() || `Obsidian: ${path.basename(input.vaultPath)}`,
    rootPath: input.vaultPath,
  } as never);

  return { ok: true, info, source: created };
}

interface NoteRow {
  id: string;
  title: string;
  path: string | null;
  text: string;
}

/**
 * The vault's shape: which notes link to which, and which tags exist.
 *
 * Parsed from indexed passages with bounded scans - enough for a personal or
 * team vault, and honest about its own limit: the `text_scanned` field tells
 * the caller how much material the graph was built from.
 */
export async function vaultOverview(tenantId: string, principals: string[], limit = 400) {
  const notes = await queryAs<NoteRow>(
    tenantId,
    `SELECT d.id, d.title, d.path,
            left(coalesce(string_agg(c.text, ' ' ORDER BY c.ordinal), ''), 60000) AS text
       FROM documents d
       LEFT JOIN chunks c ON c.document_id = d.id AND c.tenant_id = d.tenant_id
      WHERE d.tenant_id = $1 AND d.status = 'indexed'
        AND (d.mime_type = 'text/markdown' OR d.path ILIKE '%.md')
        AND EXISTS (SELECT 1 FROM acl_entries a
                     WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id
                       AND a.permission IN ('read','write','admin')
                       AND a.principal = ANY($2::text[]))
      GROUP BY d.id, d.title, d.path
      ORDER BY d.title
      LIMIT $3`,
    [tenantId, principals, limit],
  );

  const byTitle = new Map<string, { id: string; title: string; path: string | null }>();
  for (const n of notes.rows) {
    byTitle.set(n.title.toLowerCase().replace(/\.md$/i, ''), { id: n.id, title: n.title, path: n.path });
  }

  const linkCounts = new Map<string, number>();
  const linkEdges: Array<{ from: string; to: string; to_id: string | null }> = [];
  const tagCounts = new Map<string, number>();
  let totalLinks = 0;
  let totalTags = 0;

  for (const n of notes.rows) {
    const body = n.text ?? '';
    const selfKey = n.title.toLowerCase().replace(/\.md$/i, '');
    const seen = new Set<string>();

    for (const m of body.matchAll(/\[\[([^\]|#]+)(?:\|[^\]]*)?\]\]/g)) {
      const rawTarget = m[1];
      if (!rawTarget) continue;
      const target = rawTarget.trim().toLowerCase();
      if (!target || target === selfKey || seen.has(target)) continue;
      seen.add(target);
      totalLinks++;
      const hit = byTitle.get(target);
      linkEdges.push({ from: n.id, to: rawTarget.trim(), to_id: hit?.id ?? null });
      linkCounts.set(selfKey, (linkCounts.get(selfKey) ?? 0) + 1);
      if (hit) linkCounts.set(target, (linkCounts.get(target) ?? 0) + 1);
    }

    for (const m of body.matchAll(/(^|\s)#([A-Za-z0-9_\-\/]{2,40})/g)) {
      const rawTag = m[2];
      if (!rawTag) continue;
      const tag = rawTag.toLowerCase();
      totalTags++;
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }

  const orphans = notes.rows
    .filter((n) => {
      const key = n.title.toLowerCase().replace(/\.md$/i, '');
      return !linkCounts.has(key);
    })
    .slice(0, 25)
    .map((n) => ({ id: n.id, title: n.title, path: n.path }));

  const hubs = [...linkCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .map(([key, links]) => ({ title: byTitle.get(key)?.title ?? key, links }));

  return {
    notes: notes.rows.map((n) => ({ id: n.id, title: n.title, path: n.path })),
    text_scanned: notes.rows.reduce((a, n) => a + (n.text?.length ?? 0), 0),
    links: { total: totalLinks, edges: linkEdges.slice(0, 200) },
    tags: [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30)
      .map(([tag, count]) => ({ tag, count })),
    hubs,
    orphans,
  };
}
