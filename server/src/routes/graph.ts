/**
 * Graph routes: build status, on-demand extraction, and "related files".
 *
 * Building is asynchronous on purpose - a large folder takes minutes and the UI
 * must stay usable - so POST returns the row it just created and the client
 * polls /graph/status.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { queryAs } from '../db.js';
import { requireSession } from '../middleware/requestContext.js';
import {
  buildRootInBackground, listArtifacts, relatedTo, statusFor,
} from '../services/graphify.js';
import { indexPassRunning, runIndexPassShared } from '../services/scheduler.js';
import { captureDocumentChanges } from '../services/documentChanges.js';

const BuildBody = z.object({
  root_path: z.string().min(2).max(1000).optional(),
  scope: z.enum(['code', 'documents']).default('documents'),
  all_connected: z.boolean().default(false),
});

export async function graphRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Run an indexing pass now, for the caller's tenant. This is the same function
   * the timer calls, so "index now" and the scheduled pass cannot diverge.
   */
  app.post('/api/v1/index/run', { preHandler: requireSession }, async (req, reply) => {
    if (indexPassRunning()) {
      return reply.code(202).send({ already_running: true, note: 'an indexing pass is in flight; it will finish on its own' });
    }
    const summary = await runIndexPassShared(req.user!.tenantId);
    await captureDocumentChanges(req.user!.tenantId);
    return summary;
  });

  app.get('/api/v1/graph/status', { preHandler: requireSession }, async (req) => {
    return statusFor(req.user!.tenantId);
  });

  app.post('/api/v1/graph/build', { preHandler: requireSession }, async (req, reply) => {
    const parsed = BuildBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body' });
    const tenantId = req.user!.tenantId;
    const b = parsed.data;

    let roots: string[] = [];
    if (b.all_connected) {
      const r = await queryAs<{ root_path: string }>(
        tenantId,
        `SELECT root_path FROM file_sources WHERE tenant_id = $1 AND status <> 'removed'`,
        [tenantId],
      );
      roots = r.rows.map((x) => x.root_path);
      if (!roots.length) return reply.code(400).send({ error: 'no_connected_sources' });
    } else if (b.root_path) {
      roots = [b.root_path];
    } else {
      return reply.code(400).send({ error: 'root_path_or_all_connected_required' });
    }

    for (const root of roots) buildRootInBackground({ tenantId, rootPath: root, scope: b.scope });
    return reply.code(202).send({ accepted: roots, scope: b.scope, note: 'extraction runs in the background; poll /api/v1/graph/status' });
  });

  /**
   * Files the graph connects to a given document. The artifact that covers the
   * document's path is chosen automatically, so the caller only supplies an id.
   */
  app.get('/api/v1/graph/related', { preHandler: requireSession }, async (req, reply) => {
    const q = req.query as { document_id?: string; limit?: string };
    if (!q.document_id) return reply.code(400).send({ error: 'document_id_required' });
    const tenantId = req.user!.tenantId;

    const doc = await queryAs<{ path: string; title: string }>(
      tenantId,
      `SELECT path, title FROM documents WHERE tenant_id = $1 AND id = $2`,
      [tenantId, q.document_id],
    );
    if (!doc.rows.length) return reply.code(404).send({ error: 'document_not_found' });
    const target = doc.rows[0]!;

    const artifacts = (await listArtifacts(tenantId)).filter((a) => a.status === 'built');
    const limit = Math.min(Number(q.limit ?? 8) || 8, 20);
    for (const a of artifacts) {
      const rel = relatedTo({ artifactDir: a.artifact_dir, file: target.path });
      if (!rel.files.length && !rel.concepts.length) continue;

      // Only files this caller may see, and only ones that exist in the index -
      // the graph never becomes a permission bypass.
      const paths = rel.files.map((f) => f.file);
      const docs = paths.length
        ? await queryAs<{ id: string; title: string; path: string; connector: string }>(
          tenantId,
          `SELECT id::text, title, path, connector FROM documents
            WHERE tenant_id = $1 AND status = 'indexed' AND path = ANY($2::text[])`,
          [tenantId, paths],
        )
        : { rows: [] };
      const byPath = new Map(docs.rows.map((d) => [d.path, d]));

      return {
        artifact: { root_path: a.root_path, built_at: a.built_at, nodes: a.nodes, edges: a.edges },
        concepts: rel.concepts.map((c) => ({ label: c.label, community: c.community ?? null, file: c.source_file ?? null })),
        related: rel.files
          .map((f) => {
            const d = byPath.get(f.file);
            return d ? { document_id: d.id, title: d.title, path: d.path, connector: d.connector, via: f.concepts, score: f.score } : null;
          })
          .filter(Boolean)
          .slice(0, limit),
      };
    }
    return { artifact: null, concepts: [], related: [], note: 'no built graph covers this document yet' };
  });
}
