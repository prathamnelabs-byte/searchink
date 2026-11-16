/**
 * GET /api/v1/search  (Appendix B)
 *
 * The response shape is frozen - the frontend is wired against it. Fields that
 * belong to later phases are present but inert:
 *   - `permission_level` is null until acl_entries exists (Phase 2, task 6.3)
 *   - the vector arm is absent until embeddings exist (task 1.3)
 *
 * `refused` is now meaningful: it is set by the ported density gate (task 1.8)
 * and carries a reason (task 1.9). A refusal is a 200 with a typed body, never
 * a 404 and never an empty array - "there is nothing in your files about this"
 * is a real answer, not an error.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireSession } from '../middleware/requestContext.js';
import { recordSearch } from '../services/audit.js';
import { recordSearchHistory } from '../services/dashboard.js';
import { runSearch } from '../services/searchPipeline.js';
import { searchDriveLive, driveConfigured, driveStatus } from '../services/driveSearch.js';
import { queryAs } from '../db.js';
import { queryFiles as graphQueryFiles } from '../services/graphify.js';
import { embedQueryText, clipStatus } from '../services/media.js';
import { config } from '../config.js';
import { requireFeature } from '../services/access.js';

const QuerySchema = z.object({
  q: z.string().min(1).max(500),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  // Bounded: an unbounded array is the one reachable shape of the zod
  // memory-exhaustion advisory (GHSA-mrhx-c7xc-m3w5) on this codebase.
  sources: z.union([z.string().max(120), z.array(z.string().max(120)).max(20)]).optional(),
  department: z.string().max(120).optional(),
  source_kind: z.enum(['all', 'local', 'drive']).optional(),
  /** Diagnostic view of the pipeline. Handy while tuning; harmless in prod. */
  debug: z.coerce.boolean().optional(),
});

export async function searchRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/search', { preHandler: [requireSession, requireFeature('search')] }, async (req, reply) => {
    const parsed = QuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'invalid_query',
        detail: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      });
    }
    const { q, limit } = parsed.data;
    const user = req.user!;

    const sources = parsed.data.sources
      ? Array.isArray(parsed.data.sources)
        ? parsed.data.sources
        : [parsed.data.sources]
      : null;

    // Task 2.5: the search runs as this caller. An absent set yields an empty
    // array, which matches no ACL row and therefore returns nothing - the
    // fail-closed direction.
    const principals = req.principals?.principals ?? [];

    const sourceKind = parsed.data.source_kind && parsed.data.source_kind !== 'all' ? parsed.data.source_kind : null;
    // in the server log; removed once the bottleneck is fixed.
    const result = await runSearch({
      tenantId: user.tenantId, q, limit, sources, principals,
      department: parsed.data.department ?? null, sourceKind,
    });

    // Task 2.6: one row per search, carrying the user id and a query hash.
    await recordSearch({
      tenantId: user.tenantId,
      userId: user.userId,
      q,
      resultCount: result.hits.length,
      refused: result.refused,
    });

    // ---- live Google Drive arm (task 4.x) ----
    // Queried at request time, not from the index: a file shared a minute ago is
    // findable now. Absent/unconfigured Drive simply contributes nothing.
    const department = parsed.data.department ?? null;
    let driveHits: unknown[] = [];
    let driveError: string | null = null;
    let sourcesSearched = ['index'];
    try {
      if (driveConfigured()) {
        const st = await driveStatus(user.tenantId);
        if (st.connected) {
          const d = await searchDriveLive({ tenantId: user.tenantId, q, limit: Math.min(limit, 10) });
          driveHits = d.hits;
          driveError = d.error ?? null;
          sourcesSearched.push('google-drive');
        // The department filter has to reach the live Drive arm too, otherwise a
        // Drive file shows up under every department. A Drive file belongs to the
        // department named by its path segments ('Drive' with the current
        // connector; a real connector resolves the top-level folder).
        if (sourceKind === 'local') driveHits = [];      // "Local Files" means Drive contributes nothing
        // A department is an assigned label, not a path prefix, so the live arm
        // has to be filtered by the same assignment: keep a live Drive hit only
        // when its synced copy in the index belongs to this department.
        if (department) {
          const slug = department.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
          const dept = await queryAs<{ id: string }>(user.tenantId,
            `SELECT id FROM departments WHERE tenant_id = $1 AND slug = $2`,
            [user.tenantId, slug]);
          if (!dept.rows.length) {
            driveHits = [];
          } else {
            const allowed = await queryAs<{ title: string }>(user.tenantId,
              `SELECT title FROM documents
                WHERE tenant_id = $1 AND department_id = $2
                  AND connector IN ('gdrive', 'google-drive')`,
              [user.tenantId, dept.rows[0]!.id]);
            const titles = new Set(allowed.rows.map((r) => r.title.trim().toLowerCase()));
            driveHits = (d.hits as { title?: string }[]).filter((h) =>
              titles.has(String(h.title ?? '').trim().toLowerCase()));
          }
        }
        }
      }
    } catch (err) {
      driveError = (err as Error).message;
    }

    // A Drive file can arrive twice: once from the index (after a sync) and once
    // from the live arm. The live copy is the better one - it carries the view
    // link and was confirmed to exist a moment ago - so the indexed duplicate is
    // dropped rather than shown as a second row for the same file.
    const driveTitles = new Set(driveHits.map((h) => String((h as { title?: string }).title ?? '').trim().toLowerCase()));
    const indexed = driveTitles.size
      ? result.hits.filter((h) => !(h.source === 'gdrive' && driveTitles.has(String(h.title ?? '').trim().toLowerCase())))
      : result.hits;



    // ---- media arm: pictures and clips matched by what they look like ----
    // The query is projected into CLIP's space and compared with the fingerprints
    // of your images/video keyframes. Permission filtering happens in SQL, so a
    // frame the caller may not read can never be a candidate.
    let mediaHits: typeof result.hits = [];
    let mediaNote: string | null = null;
    let mediaVisualTotal = 0;
    try {
      const vec = await embedQueryText(q);
      if (vec) {
        const lit = `[${vec.join(',')}]`;
        const rows = (await queryAs<{
          document_id: string; title: string; connector: string; path: string | null;
          kind: string; width: number | null; height: number | null; duration_s: number | null;
          sim: number; best_t: number | null; modified_at: string | null;
        }>(
          user.tenantId,
          `SELECT d.id::text AS document_id, d.title, d.connector, d.path,
                  mi.kind, mi.width, mi.height, mi.duration_s,
                  MAX(1 - (f.embedding <=> $2::vector))::float AS sim,
                  (array_agg(f.t_seconds ORDER BY f.embedding <=> $2::vector))[1] AS best_t,
                  to_char(d.updated_at, 'YYYY-MM-DD') AS modified_at
             FROM media_frames f
             JOIN media_items mi ON mi.id = f.media_item_id
             JOIN documents d ON d.id = mi.document_id
            WHERE d.tenant_id = $1 AND d.status = 'indexed'
              AND EXISTS (SELECT 1 FROM acl_entries a
                           WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id
                             AND a.permission IN ('read','write','admin')
                             AND a.principal = ANY($3::text[]))
              -- the source filter must apply here too: without it, choosing
              -- "Google Drive" still returned local photos
              AND ($4::text IS NULL
                   OR ($4 = 'drive' AND d.connector IN ('gdrive', 'google-drive'))
                   OR ($4 = 'local' AND d.connector NOT IN ('gdrive', 'google-drive')))
              AND ($5::text IS NULL
                   OR d.path LIKE $5::text || '%'
                   OR EXISTS (SELECT 1 FROM departments dep
                               WHERE dep.tenant_id = d.tenant_id AND dep.id = d.department_id
                                 AND dep.slug = regexp_replace(lower($5::text), '/$', '')))
            GROUP BY d.id, d.title, d.connector, d.path, mi.kind, mi.width, mi.height, mi.duration_s
            ORDER BY sim DESC
            LIMIT 8`,
          [user.tenantId, lit, principals, sourceKind, department ? department.replace(/[%_]/g, '') + '/' : null],
        )).rows.filter((x) => x.sim >= config.MEDIA_MIN_SIM);

        mediaHits = rows.map((x) => ({
          document_id: x.document_id,
          title: x.title,
          source: x.connector,
          path_segments: (x.path ?? '').split('/').filter(Boolean),
          snippet: '',
          modified_at: x.modified_at ?? '',
          permission_level: null,
          score: Number(x.sim.toFixed(3)),
          coverage: 0,
          why: x.kind === 'video'
            ? `visually similar${x.best_t != null ? ` at ${Math.round(x.best_t)}s` : ''}`
            : 'visually similar',
          media: {
            kind: x.kind, width: x.width, height: x.height, duration_s: x.duration_s,
            similarity: Number(x.sim.toFixed(3)),
          },
        } as typeof result.hits[number]));

        if (mediaHits.length) {
          // Attach visual info to an existing text hit instead of listing the same
          // file twice.
          const byId = new Map(mediaHits.map((h) => [h.document_id, h]));
          const merged = result.hits.map((h) => {
            const m = byId.get(h.document_id);
            if (m) { byId.delete(h.document_id); return { ...h, media: m.media, why: h.why ?? m.why } as typeof h; }
            return h;
          });
          result.hits.length = 0;
          result.hits.push(...merged);
          mediaHits = [...byId.values()];
          mediaVisualTotal = rows.length;      // merged into text hits + standalone
        }
        if (!mediaVisualTotal) mediaVisualTotal = mediaHits.length;
        if (mediaVisualTotal) sourcesSearched.push('media');
        mediaNote = clipStatus().ready ? null : 'visual model not loaded yet';
      } else {
        mediaNote = clipStatus().error ?? 'visual model unavailable';
      }
    } catch (err) {
      mediaNote = (err as Error).message.slice(0, 120);
    }


    // ---- Graphify arm: files the knowledge graph associates with this query ----
    // The graph is a relationship index, not a document store: each node carries a
    // source_file, which is resolved back to an indexed document under this
    // caller's permissions, department and source filter. Nothing is invented - a
    // graph hit exists only if the file is in the index and the caller may see it.
    let graphHits: typeof result.hits = [];
    let graphConcepts: string[] = [];
    let graphArtifacts = 0;
    try {
      const gq = await graphQueryFiles({ tenantId: user.tenantId, q, limit: 12 });
      graphArtifacts = gq.artifacts;
      if (gq.hits.length) {
        const files = gq.hits.map((h) => h.file.replace(/\\/g, '/'));
        const params: unknown[] = [user.tenantId];
        const likes = files.map((f) => {
          params.push('%' + f.replace(/[%_]/g, ''));
          return `d.path LIKE $${params.length}`;
        });
        const dept = department ? department.replace(/[%_]/g, '') + '/' : null;
        if (dept) { params.push(dept); }
        const deptIdx = dept ? params.length : null;
        if (sourceKind) params.push(sourceKind);
        const kindIdx = sourceKind ? params.length : null;
        const rows = (await queryAs<{ id: string; title: string; path: string; connector: string; modified_at: string }>(
          user.tenantId,
          `SELECT d.id::text, d.title, d.path, d.connector,
                  to_char(d.updated_at, 'YYYY-MM-DD') AS modified_at
             FROM documents d
            WHERE d.tenant_id = $1 AND d.status = 'indexed' AND (${likes.join(' OR ')})
              ${deptIdx ? `AND d.path LIKE $${deptIdx}` : ''}
              ${kindIdx ? `AND (($${kindIdx} = 'drive' AND d.connector IN ('gdrive','google-drive'))
                          OR ($${kindIdx} = 'local' AND d.connector NOT IN ('gdrive','google-drive')))` : ''}
            LIMIT 20`,
          params,
        )).rows;
        const seenIds = new Set([...indexed, ...(driveHits as { document_id?: string }[])].map((h) => h.document_id));
        const seenTitles = new Set([...indexed, ...(driveHits as { title?: string }[])].map((h) => String(h.title ?? '').toLowerCase()));
        const byPath = new Map(gq.hits.map((h) => [h.file.replace(/\\/g, '/'), h]));
        graphHits = rows
          .filter((d) => !seenIds.has(d.id) && !seenTitles.has(String(d.title).toLowerCase()))
          .map((d) => {
            const g = [...byPath.entries()].find(([f]) => d.path.endsWith(f))?.[1];
            return {
              document_id: d.id, title: d.title, source: 'graph',
              path_segments: d.path.split('/'), snippet: '',
              modified_at: d.modified_at, permission_level: null,
              score: g?.score ?? 1, coverage: 0,
              why: g?.concepts?.length ? 'related through ' + g.concepts.slice(0, 3).join(', ') : 'related in the knowledge graph',
            } as typeof result.hits[number];
          });
        if (graphHits.length || gq.concepts.length) sourcesSearched.push('graph');
        graphConcepts = gq.concepts;
      }
    } catch { /* the graph arm never breaks a search */ }

    // ---- media enrichment: any arm can find a picture, all of them should show it ----
    // A filename search ("IMG_2043"), a folder search or a metadata match reaches a
    // media document through the text arms, where there is no visual similarity to
    // report. Without this the row would render as a plain file with no thumbnail
    // and no kind, which reads as "the photo feature is not working".
    let mediaEnriched = 0;
    try {
      // Only real document ids: the live Drive arm uses synthetic ids like
      // 'drive:drv-123', and a single non-UUID value makes the whole uuid[] cast
      // fail - which silently disabled enrichment for every arm.
      const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const ids = [...new Set([...indexed, ...(driveHits as { document_id?: string }[]), ...mediaHits]
        .map((h) => h.document_id).filter((x): x is string => Boolean(x) && UUID.test(String(x))))];
      if (ids.length) {
        const rows = await queryAs<{
          document_id: string; kind: string; width: number | null; height: number | null;
          duration_s: number | null; frames: number; has_thumb: boolean;
        }>(
          user.tenantId,
          `SELECT mi.document_id::text, mi.kind, mi.width, mi.height, mi.duration_s, mi.frames,
                  (mi.thumb_key IS NOT NULL) AS has_thumb
             FROM media_items mi
            WHERE mi.tenant_id = $1 AND mi.document_id = ANY($2::uuid[])`,
          [user.tenantId, ids],
        );
        const byId = new Map(rows.rows.map((r) => [r.document_id, r]));
        const attach = <T extends { document_id: string; media?: unknown; why?: string }>(h: T): T => {
          const m = byId.get(h.document_id);
          if (!m || h.media) return h;
          mediaEnriched++;
          return {
            ...h,
            media: { kind: m.kind, width: m.width, height: m.height, duration_s: m.duration_s },
            why: h.why ?? (m.kind === 'video' ? 'video in your files' : 'image in your files'),
          };
        };
        result.hits = result.hits.map(attach) as typeof result.hits;
        mediaHits = mediaHits.map(attach);
        graphHits = graphHits.map(attach);
      }
    } catch { /* enrichment is cosmetic; never break a search for it */ }

    // The same file stored in two connected folders is ONE document to the user.
    // They are collapsed here (by content hash) so a folder connected twice —
    // an old local copy plus its OneDrive sibling — never shows the same result
    // twice. The best-scoring copy wins; its path is what the user sees.
    const byHash = new Map<string, number>();
    for (const h of indexed) {
      if (!h.content_hash) continue;
      const at = indexed.indexOf(h);
      const first = byHash.get(h.content_hash);
      if (first === undefined) { byHash.set(h.content_hash, at); continue; }
      // keep whichever copy scored higher; drop the other
      const keep = indexed[first]!; const drop = h;
      if (drop.score > keep.score) { indexed[first] = drop; indexed[at] = keep; }
    }
    for (let i = indexed.length - 1; i >= 0; i--) {
      const h = indexed[i]!;
      if (!h.content_hash) continue;
      const first = indexed.findIndex((x) => x.content_hash === h.content_hash);
      if (first !== i) indexed.splice(i, 1);
    }

    // The audit trail keeps only a hash of the query; the dashboard's "Recent
    // searches" needs the caller's own text, so it is stored separately, scoped
    // to this user, and clearable by them.
    await recordSearchHistory({
      tenantId: user.tenantId,
      userId: user.userId,
      q,
      resultCount: result.hits.length,
    }).catch(() => undefined);

    // One row per document. The arms overlap by nature — a photo is both an
    // indexed file and a visual match, and the graph arm can name a document the
    // index already returned — so collapse across ALL arms, not only inside
    // `indexed`. Without this the same file appeared twice (once per connected
    // copy) and a graph hit repeated an index hit.
    const combined = [...indexed, ...(driveHits as typeof result.hits), ...mediaHits, ...graphHits];
    const seenDoc = new Set<string>();
    const seenHash = new Set<string>();
    const merged: typeof result.hits = [];
    for (const h of combined) {
      const id = String((h as { document_id?: string }).document_id ?? '');
      const hash = (h as { content_hash?: string | null }).content_hash;
      if (id && seenDoc.has(id)) continue;
      if (hash && seenHash.has(hash)) continue;
      if (id) seenDoc.add(id);
      if (hash) seenHash.add(hash);
      merged.push(h);
    }

    // A hit that matched none of the query (coverage 0) and scored below the
    // weakest real match is not a poor result — it is not a result. Before this
    // filter, "asdkjh qweoiu zzz" returned eight screenshots at score 0.27 and
    // coverage 0, because a vector index always has a nearest neighbour. An
    // agent reading that list concludes the workspace has something relevant
    // when it has nothing.
    //
    // The rule is deliberately narrow: coverage 0 alone does not disqualify a
    // hit (an image match can be real without sharing a token), and a low score
    // alone does not either. Both must hold.
    const lowRelevanceFloor = 1;
    const relevant = merged.filter((h) => {
      const coverage = Number((h as { coverage?: number }).coverage ?? 0);
      const score = Number((h as { score?: number }).score ?? 0);
      return coverage > 0 || score >= lowRelevanceFloor;
    });
    const droppedLowRelevance = merged.length - relevant.length;

    return {
      refused: result.refused,
      reason: result.reason,
      intent: result.intent,
      // The slice has to allow for every arm: a full page of text hits used to
      // push the picture matches off the end of the list.
      hits: relevant.slice(0, limit + driveHits.length + graphHits.length + mediaHits.length),
      // Silence about a filter is worse than the filter: the caller can see that
      // something was removed and why.
      ...(droppedLowRelevance > 0
        ? { filtered: { low_relevance: droppedLowRelevance, rule: 'coverage = 0 and score < 1' } }
        : {}),
      graph: { artifacts: graphArtifacts, concepts: graphConcepts, hits: graphHits.length },
      // `found` is what the media arm retrieved; `hits` is how many survived the
      // floor and actually appear in the list. Reporting only the former told a
      // caller there were eight pictures when the list contained none.
      media: {
        hits: mediaHits.filter((h) => relevant.includes(h)).length,
        found: mediaVisualTotal,
        note: mediaNote,
      },
      sources_searched: sourcesSearched,
      drive_error: driveError,
      source_kind: sourceKind ?? 'all',
      citations: result.citations,
      answer: result.answer,
      trace_id: req.id,

      took_ms: req.startTime
        ? Math.round(Number(process.hrtime.bigint() - req.startTime) / 1e6)
        : null,
      ...(parsed.data.debug ? { diagnostics: result.diagnostics } : {}),
    };
  });
}
