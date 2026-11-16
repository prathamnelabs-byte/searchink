/**
 * Obsidian vault indexing: notes as first-class documents, with their structure.
 *
 * A vault is a folder of markdown, so the generic folder connector already made
 * the text searchable — and that is exactly why the old integration added nothing.
 * What a vault has that a folder does not is *structure that retrieval can use*:
 * a heading tree, `[[wiki links]]`, aliases and tags. Dropping that on the floor
 * meant "what did I conclude about pricing" matched a note that merely mentioned
 * pricing once, while the note titled "Pricing decision" that links to it sat
 * unread.
 *
 * So this module keeps the structure:
 *
 *   obsidian_vaults   one row per connected vault
 *   obsidian_notes    one row per note: path, title, aliases, frontmatter, backlinks
 *   obsidian_links    resolved and unresolved [[links]], so backlinks are a JOIN
 *   obsidian_tags     inline and frontmatter tags
 *
 * Chunks are cut on headings, and each chunk carries its heading path as the
 * chunk label ("Pricing › Discounting rules"). Lexical search already matches on
 * label, so a section of a long note can outrank the note as a whole.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { queryAs } from '../db.js';
import { ingestDocument } from './ingest.js';
import type { Chunk } from './chunk.js';

const SKIP_DIRS = new Set(['.obsidian', '.trash', '.git', 'node_modules', '.DS_Store']);
const MAX_NOTE_BYTES = 400_000;

export interface ParsedNote {
  title: string;
  aliases: string[];
  tags: string[];
  frontmatter: Record<string, unknown>;
  links: { target: string; alias: string | null; heading: string | null }[];
  chunks: Chunk[];
}

/** Strip quotes and brackets from a frontmatter scalar. */
function scalar(v: string): string {
  return v.trim().replace(/^["'[]+|["'\]]+$/g, '').trim();
}

/** `aliases: [a, b]` or a YAML list under `aliases:`. */
function listValue(raw: string, following: string[]): string[] {
  const inline = raw.replace(/^\[|\]$/g, '').trim();
  if (inline) return inline.split(',').map(scalar).filter(Boolean);
  const out: string[] = [];
  for (const line of following) {
    const m = line.match(/^\s*-\s+(.+)$/);
    if (!m) break;
    const v = scalar(m[1] ?? '');
    if (v) out.push(v);
  }
  return out;
}

/**
 * Frontmatter is YAML, but a vault only ever needs the handful of keys that
 * describe a note. Parsing those is more forgiving than a YAML dependency and
 * cannot fail a whole vault on one malformed note.
 */
export function parseFrontmatter(md: string): { data: Record<string, unknown>; body: string } {
  const m = md.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { data: {}, body: md };
  const lines = (m[1] ?? '').split(/\r?\n/);
  const data: Record<string, unknown> = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    const key = (kv[1] ?? '').toLowerCase();
    const raw = kv[2] ?? '';
    if (['aliases', 'alias', 'tags', 'tag', 'cssclasses'].includes(key)) {
      data[key] = listValue(raw, lines.slice(i + 1));
    } else {
      data[key] = scalar(raw);
    }
  }
  return { data, body: md.slice(m[0].length) };
}

/** [[Target]], [[Target|label]], [[Target#Heading]], ![[Embed]] */
export function parseLinks(body: string): { target: string; alias: string | null; heading: string | null }[] {
  const out: { target: string; alias: string | null; heading: string | null }[] = [];
  const seen = new Set<string>();
  for (const m of body.matchAll(/!?\[\[([^\]]+)\]\]/g)) {
    const inner = (m[1] ?? '').trim();
    if (!inner) continue;
    const [pathPart, aliasPart] = inner.split('|');
    const [targetRaw, headingPart] = (pathPart ?? '').split('#');
    const target = (targetRaw ?? '').trim();
    if (!target) continue;
    const key = `${target.toLowerCase()}#${headingPart ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      target,
      alias: aliasPart ? aliasPart.trim() : null,
      heading: headingPart ? headingPart.trim() : null,
    });
  }
  return out;
}

/** Inline #tags, ignoring headings, code fences, URLs and hex colours. */
export function parseTags(body: string): string[] {
  const tags = new Set<string>();
  const withoutCode = body.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]+`/g, ' ');
  for (const m of withoutCode.matchAll(/(^|[\s(])#([A-Za-z][\w/-]{1,40})/g)) {
    const tag = m[2];
    if (!tag || /^[0-9a-f]{3,8}$/i.test(tag)) continue;
    tags.add(tag.toLowerCase());
  }
  return [...tags];
}

/**
 * Cut a note on its own headings. Each chunk keeps the heading path, so retrieval
 * can express "this paragraph is from Pricing › Discounting rules" instead of
 * "somewhere in a 4,000-word note".
 */
export function noteChunks(title: string, body: string, budget = 1400): Chunk[] {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const sections: { heading: string[]; text: string[] }[] = [{ heading: [], text: [] }];

  let inFence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    const h = !inFence ? line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/) : null;
    if (h) {
      const level = (h[1] ?? '#').length;
      const label = (h[2] ?? '').trim();
      const trail = sections[sections.length - 1]!.heading.slice(0, level - 1);
      sections.push({ heading: [...trail, label], text: [] });
    } else {
      sections[sections.length - 1]!.text.push(line);
    }
  }

  const chunks: Chunk[] = [];
  const push = (heading: string[], text: string) => {
    const clean = text.replace(/\n{3,}/g, '\n\n').trim();
    if (!clean) return;
    const label = heading.length ? `${title} › ${heading.join(' › ')}` : title;
    // A section longer than the budget is split on paragraph boundaries.
    if (clean.length > budget) {
      let rest = clean;
      while (rest.length) {
        let cut = rest.lastIndexOf('\n\n', budget);
        if (cut < budget * 0.4) cut = rest.lastIndexOf('\n', budget);
        if (cut < budget * 0.4) cut = budget;
        const part = rest.slice(0, cut).trim();
        if (part) chunks.push({ ordinal: chunks.length, kind: 'section', label, text: part, tokenCount: Math.max(1, Math.round(part.length / 4)) });
        rest = rest.slice(cut).trim();
      }
      return;
    }
    chunks.push({ ordinal: chunks.length, kind: 'section', label, text: clean, tokenCount: Math.max(1, Math.round(clean.length / 4)) });
  };

  // Merge tiny sections (a heading with one line) into the previous chunk so the
  // index is not made of 12-character fragments.
  let carry: { heading: string[]; text: string } | null = null;
  for (const section of sections) {
    const bodyText = section.text.join('\n').trim();
    if (carry && bodyText.length < 160) {
      carry.text += `\n\n${bodyText}`;
      continue;
    }
    if (carry) push(carry.heading, carry.text);
    carry = { heading: section.heading, text: bodyText };
  }
  if (carry) push(carry.heading, carry.text);

  if (!chunks.length) {
    const fallback = body.trim();
    if (fallback) chunks.push({ ordinal: 0, kind: 'section', label: title, text: fallback, tokenCount: Math.max(1, Math.round(fallback.length / 4)) });
  }
  return chunks;
}

/** Parse one note into everything the index and the graph need. */
export function parseNote(relPath: string, md: string): ParsedNote {
  const { data, body } = parseFrontmatter(md);
  const base = path.basename(relPath).replace(/\.md$/i, '');
  const fmTitle = typeof data.title === 'string' ? data.title : '';
  const title = (fmTitle || base).trim();

  const aliases = [
    ...(Array.isArray(data.aliases) ? (data.aliases as string[]) : []),
    ...(Array.isArray(data.alias) ? (data.alias as string[]) : []),
  ].filter(Boolean);

  const fmTags = [
    ...(Array.isArray(data.tags) ? (data.tags as string[]) : []),
    ...(Array.isArray(data.tag) ? (data.tag as string[]) : []),
  ].map((t) => String(t).toLowerCase().replace(/^#/, '')).filter(Boolean);

  return {
    title,
    aliases,
    tags: [...new Set([...fmTags, ...parseTags(body)])],
    frontmatter: data,
    links: parseLinks(body),
    chunks: noteChunks(title, body),
  };
}

/** Walk a vault, returning vault-relative markdown paths. */
export async function listNotes(root: string, limit = 5000): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string) => {
    if (out.length >= limit) return;
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (out.length >= limit) break;
      if (e.name.startsWith('.') && e.isDirectory()) continue;
      if (SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full);
      } else if (e.name.toLowerCase().endsWith('.md')) {
        out.push(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  };
  await walk(root);
  return out.sort();
}

const norm = (s: string): string => s.toLowerCase().replace(/\.md$/i, '').replace(/\s+/g, ' ').trim();

/**
 * Index (or re-index) a vault.
 *
 * Notes are ingested through the normal pipeline, so they inherit object storage,
 * ACLs, metadata and embeddings; only the chunking and the extra structure are
 * vault-specific. Link resolution happens after every note exists, because
 * `[[Pricing]]` may point at a note that is indexed later in the walk.
 */
export async function indexVault(input: {
  tenantId: string;
  userId: string;
  vaultId: string;
  onProgress?: (done: number, total: number) => void;
}): Promise<{ notes: number; links: number; unresolved: number; tags: number; skipped: number }> {
  const v = await queryAs<{ id: string; root_path: string; label: string }>(
    input.tenantId,
    `SELECT id::text AS id, root_path, label FROM obsidian_vaults WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.vaultId],
  );
  const vault = v.rows[0];
  if (!vault) throw new Error('vault not found');

  const rels = await listNotes(vault.root_path);
  const principals = [`user:${input.userId}`, 'tenant:' + input.tenantId];

  let done = 0;
  const seen = new Set<string>();
  const failures: string[] = [];

  for (const rel of rels) {
    const full = path.join(vault.root_path, rel);
    try {
      const st = await fs.stat(full);
      if (st.size > MAX_NOTE_BYTES) { failures.push(`${rel}: larger than ${MAX_NOTE_BYTES} bytes`); continue; }
      const md = await fs.readFile(full, 'utf8');
      const note = parseNote(rel, md);
      // The external id becomes part of an object-store filename, and Windows
      // rejects ':' — which a note called "Meeting 2026-10-10" survives but
      // "vault:<uuid>:..." does not. Keep the readable path in `doc.path`.
      const safeRel = rel.replace(/[^A-Za-z0-9._/-]+/g, '-');
      const externalId = `vault-${input.vaultId}-${safeRel}`;

      const res = await ingestDocument(
        input.tenantId,
        'obsidian',
        {
          externalId,
          title: note.title,
          mimeType: 'text/markdown',
          path: rel,
          content: Buffer.from(md, 'utf8'),
          text: md,
          sourceUpdatedAt: st.mtime.toISOString(),
          principals,
          // Frontmatter dates beat filesystem noise for a note.
          meta: { frontmatter: note.frontmatter, aliases: note.aliases, tags: note.tags },
        } as never,
        input.userId,
        { chunks: note.chunks, force: true },
      );

      const docId = res.documentId;
      await queryAs(
        input.tenantId,
        `INSERT INTO obsidian_notes (tenant_id, document_id, vault_id, rel_path, title, aliases, frontmatter, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6::text[],$7::jsonb, now())
         ON CONFLICT (document_id) DO UPDATE
           SET rel_path = EXCLUDED.rel_path, title = EXCLUDED.title,
               aliases = EXCLUDED.aliases, frontmatter = EXCLUDED.frontmatter, updated_at = now()`,
        [input.tenantId, docId, input.vaultId, rel, note.title, note.aliases, JSON.stringify(note.frontmatter)],
      );
      await queryAs(input.tenantId, `DELETE FROM obsidian_links WHERE from_document_id = $1`, [docId]);
      await queryAs(input.tenantId, `DELETE FROM obsidian_tags WHERE document_id = $1`, [docId]);
      for (const tag of note.tags) {
        await queryAs(
          input.tenantId,
          `INSERT INTO obsidian_tags (tenant_id, document_id, tag) VALUES ($1,$2,$3)
           ON CONFLICT DO NOTHING`,
          [input.tenantId, docId, tag],
        );
      }
      for (const link of note.links) {
        await queryAs(
          input.tenantId,
          `INSERT INTO obsidian_links (tenant_id, from_document_id, to_title, target_key, alias, heading)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [input.tenantId, docId, link.target, norm(link.target), link.alias, link.heading],
        );
      }
      seen.add(externalId);
      done++;
      input.onProgress?.(done, rels.length);
    } catch (err) {
      failures.push(`${rel}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Resolve links now that every note exists: title, then alias, then path stem.
  await queryAs(
    input.tenantId,
    `UPDATE obsidian_links l
        SET to_document_id = n.document_id
       FROM obsidian_notes n
      WHERE l.tenant_id = $1 AND l.to_document_id IS NULL
        AND n.tenant_id = l.tenant_id
        AND (lower(n.title) = l.target_key
             OR l.target_key = ANY(SELECT lower(a) FROM unnest(n.aliases) a)
             OR l.target_key = lower(regexp_replace(n.rel_path, '\\.md$', ''))
             OR l.target_key = lower(regexp_replace(n.rel_path, '^.*/', '')))`,
    [input.tenantId],
  );

  // A note that has been deleted from the vault should not linger in the index.
  await queryAs(
    input.tenantId,
    `UPDATE documents d SET status = 'deleted'
      WHERE d.tenant_id = $1 AND d.connector = 'obsidian'
        AND d.external_id LIKE $2 AND d.status = 'indexed'
        AND d.external_id <> ALL($3::text[])`,
    [input.tenantId, `vault-${input.vaultId}-%`, [...seen]],
  ).catch(() => undefined);

  const stats = await queryAs<{ notes: string; links: string; unresolved: string; tags: string }>(
    input.tenantId,
    `SELECT
       (SELECT count(*) FROM obsidian_notes WHERE tenant_id = $1 AND vault_id = $2)::text AS notes,
       (SELECT count(*) FROM obsidian_links WHERE tenant_id = $1)::text AS links,
       (SELECT count(*) FROM obsidian_links WHERE tenant_id = $1 AND to_document_id IS NULL)::text AS unresolved,
       (SELECT count(*) FROM obsidian_tags WHERE tenant_id = $1)::text AS tags`,
    [input.tenantId, input.vaultId],
  );

  await queryAs(
    input.tenantId,
    `UPDATE obsidian_vaults SET indexed_at = now(), note_count = $3, link_count = $4, last_error = $5
      WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.vaultId, Number(stats.rows[0]?.notes ?? 0), Number(stats.rows[0]?.links ?? 0),
     failures.length ? failures.slice(0, 3).join('; ').slice(0, 400) : null],
  );

  return {
    notes: Number(stats.rows[0]?.notes ?? 0),
    links: Number(stats.rows[0]?.links ?? 0),
    unresolved: Number(stats.rows[0]?.unresolved ?? 0),
    tags: Number(stats.rows[0]?.tags ?? 0),
    skipped: rels.length - done,
  };
}

export interface RelatedNote {
  document_id: string;
  title: string;
  rel_path: string;
  why: string;
  direction: 'out' | 'in';
}

export interface VaultSeed {
  document_id: string;
  title: string;
  rel_path: string;
  why: string;
  score: number;
  snippet: string;
}

const SEED_STOP = new Set(['what', 'who', 'when', 'where', 'why', 'how', 'which', 'explain', 'describe',
  'summarise', 'summarize', 'tell', 'give', 'show', 'list', 'please', 'the', 'this', 'that', 'these',
  'those', 'there', 'their', 'from', 'with', 'and', 'but', 'for', 'are', 'was', 'were', 'has', 'have',
  'had', 'will', 'into', 'about', 'over', 'after', 'before', 'does', 'did', 'our', 'your', 'need',
  'needs', 'level', 'much', 'many', 'should', 'would', 'could', 'can', 'not', 'you', 'they']);

/**
 * Which notes is this question about?
 *
 * The document index answers this for big files: they contain enough words that a
 * BM25 score separates them. A vault note is 200 words, so in a corpus of tens of
 * thousands of documents it almost never reaches the cut-off — even when its title
 * is the subject of the question ("what discount needs founder approval" is the note
 * literally called *Discounting rules*).
 *
 * So resolve the subject separately, from the vault's own vocabulary: titles,
 * aliases and tags. This is a resolver, not a ranker — it only proposes seeds, and
 * every seed is ACL-checked like any other document.
 */
export async function resolveVaultSeeds(
  tenantId: string,
  principals: string[],
  q: string,
  limit = 3,
): Promise<VaultSeed[]> {
  const words = (q.toLowerCase().match(/[a-z][a-z0-9-]{2,}/g) ?? [])
    .filter((w) => !SEED_STOP.has(w))
    .slice(0, 12);
  const tags = (q.match(/#([a-z][\w/-]{1,40})/gi) ?? []).map((t) => t.slice(1).toLowerCase());
  if (!words.length && !tags.length) return [];

  const res = await queryAs<VaultSeed>(
    tenantId,
    `WITH scored AS (
       SELECT n.document_id::text AS document_id, n.title, n.rel_path,
              -- how many of the question's words appear in the note's own name
              (SELECT count(*) FROM unnest($3::text[]) w
                WHERE lower(n.title) ~ ('(^|[^a-z0-9])' || w) OR lower(n.rel_path) ~ ('(^|[^a-z0-9])' || w)
                   OR EXISTS (SELECT 1 FROM unnest(n.aliases) a WHERE lower(a) ~ ('(^|[^a-z0-9])' || w))) AS hits,
              -- an explicit #tag in the question is a stronger signal than a word
              (SELECT count(*) FROM obsidian_tags t
                WHERE t.document_id = n.document_id AND t.tag = ANY($4::text[])) AS tag_hits,
              (SELECT string_agg(a, ', ') FROM unnest(n.aliases) a) AS alias_list
         FROM obsidian_notes n
        WHERE n.tenant_id = $1
     )
     SELECT s.document_id, s.title, s.rel_path,
            CASE WHEN s.tag_hits > 0 THEN 'tagged ' || s.title
                 WHEN s.alias_list IS NOT NULL THEN 'known as ' || coalesce(s.alias_list, s.title)
                 ELSE 'note titled ' || s.title END AS why,
            (s.hits::float + s.tag_hits * 2.0)::float AS score,
            coalesce((SELECT string_agg(left(c.text, 600), E'\n\n' ORDER BY c.ordinal)
                        FROM chunks c WHERE c.document_id = d.id), '') AS snippet
       FROM scored s
       JOIN documents d ON d.id::text = s.document_id AND d.tenant_id = $1 AND d.status = 'indexed'
      WHERE (s.hits >= 2 OR s.tag_hits > 0
             OR lower(s.title) = ANY($5::text[]) OR lower(s.rel_path) = ANY($6::text[]))
        AND EXISTS (SELECT 1 FROM acl_entries a
                     WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id
                       AND a.permission IN ('read','write','admin')
                       AND a.principal = ANY($2::text[]))
      ORDER BY score DESC, s.title
      LIMIT $7`,
    [tenantId, principals, words, tags, words, words.map((w) => w + '.md'), limit],
  ).catch(() => ({ rows: [] as VaultSeed[] }));

  return res.rows;
}

/**
 * Expand seeds one hop along the link graph.
 *
 * A note is rarely the whole answer: "Pricing decision" links to the client it
 * affected and the rule it created. Those neighbours are retrieved by *structure*
 * rather than by keyword, which is the one thing a vault has that a folder does not.
 */
export async function vaultGraphEvidence(
  tenantId: string,
  principals: string[],
  seeds: VaultSeed[],
  perSeed = 3,
): Promise<(RelatedNote & { seed_title: string })[]> {
  const out: (RelatedNote & { seed_title: string })[] = [];
  const seen = new Set(seeds.map((s) => s.document_id));
  for (const seed of seeds.slice(0, 3)) {
    const neighbours = await relatedNotes(tenantId, seed.document_id, principals, perSeed).catch(() => []);
    for (const n of neighbours) {
      if (seen.has(n.document_id)) continue;
      seen.add(n.document_id);
      out.push({ ...n, seed_title: seed.title });
    }
  }
  return out;
}

/**
 * Neighbours of a note: what it links to, and what links to it.
 *
 * Retrieval uses this for expansion — a question answered by "Pricing decision"
 * is usually also answered by the note that links to it. Everything is
 * ACL-checked against the caller, so the graph cannot surface a note the user
 * cannot read.
 */
export async function relatedNotes(
  tenantId: string,
  documentId: string,
  principals: string[],
  limit = 8,
): Promise<RelatedNote[]> {
  const res = await queryAs<RelatedNote>(
    tenantId,
    `WITH outbound AS (
       SELECT l.to_document_id AS document_id, 'out' AS direction, l.target_key AS why
         FROM obsidian_links l
        WHERE l.tenant_id = $1 AND l.from_document_id = $2 AND l.to_document_id IS NOT NULL
     ), inbound AS (
       SELECT l.from_document_id AS document_id, 'in' AS direction, n.title AS why
         FROM obsidian_links l
         JOIN obsidian_notes n ON n.document_id = l.from_document_id AND n.tenant_id = l.tenant_id
        WHERE l.tenant_id = $1 AND l.to_document_id = $2
     ), links_both AS (
       SELECT document_id, min(direction) AS direction, min(why) AS why
         FROM (SELECT * FROM outbound UNION ALL SELECT * FROM inbound) x
        GROUP BY document_id
     )
     SELECT b.document_id::text AS document_id, d.title, n.rel_path, b.why, b.direction
       FROM links_both b
       JOIN documents d ON d.id = b.document_id AND d.tenant_id = $1 AND d.status = 'indexed'
       JOIN obsidian_notes n ON n.document_id = b.document_id AND n.tenant_id = $1
      WHERE EXISTS (SELECT 1 FROM acl_entries a
                     WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id
                       AND a.permission IN ('read','write','admin')
                       AND a.principal = ANY($3::text[]))
      ORDER BY (b.direction = 'out') DESC, d.title
      LIMIT $4`,
    [tenantId, documentId, principals, limit],
  ).catch(() => ({ rows: [] as RelatedNote[] }));
  return res.rows;
}
