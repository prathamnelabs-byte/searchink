/**
 * Media endpoints.
 *
 * The thumbnail is addressed by DOCUMENT ID, never by path: the caller has
 * already been checked against the document's ACL to reach this id, and no file
 * system path is ever handed to the browser.
 */
import type { FastifyInstance } from 'fastify';
import { queryAs } from '../db.js';
import { requireSession } from '../middleware/requestContext.js';
import { backfillMedia, clipStatus, mediaQueueDepth, mediaQueueStats, thumbnailFor } from '../services/media.js';

export async function mediaRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/media/:id/thumb', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    // ACL first: no thumbnail for a document this caller cannot read.
    const allowed = await queryAs<{ id: string }>(
      req.user!.tenantId,
      `SELECT d.id::text FROM documents d
        WHERE d.tenant_id = $1 AND d.id = $2 AND d.status = 'indexed'
          AND EXISTS (SELECT 1 FROM acl_entries a
                       WHERE a.document_id = d.id AND a.tenant_id = d.tenant_id
                         AND a.permission IN ('read','write','admin')
                         AND a.principal = ANY($3::text[]))`,
      [req.user!.tenantId, id, req.principals?.principals ?? []],
    );
    if (!allowed.rows.length) return reply.code(404).send({ error: 'not_found' });

    const buf = await thumbnailFor(req.user!.tenantId, id);
    if (!buf) return reply.code(404).send({ error: 'no_thumbnail' });
    return reply
      .header('content-type', 'image/jpeg')
      .header('cache-control', 'private, max-age=3600')
      .send(buf);
  });

  /** Media detail for the UI: kind, dimensions, duration, EXIF-derived facts. */
  app.get('/api/v1/media/:id', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const r = await queryAs<{
      kind: string; width: number | null; height: number | null; duration_s: number | null;
      codec: string | null; fps: number | null; file_bytes: string | null; taken_at: string | null;
      camera: string | null; gps: string | null; frames: number; has_thumb: boolean;
    }>(
      req.user!.tenantId,
      `SELECT mi.kind, mi.width, mi.height, mi.duration_s, mi.codec, mi.fps, mi.file_bytes::text,
              to_char(mi.taken_at, 'YYYY-MM-DD HH24:MI') AS taken_at, mi.camera, mi.gps, mi.frames,
              (mi.thumb_key IS NOT NULL) AS has_thumb
         FROM media_items mi
         JOIN documents d ON d.id = mi.document_id
        WHERE mi.tenant_id = $1 AND d.id = $2`,
      [req.user!.tenantId, id],
    );
    if (!r.rows.length) return reply.code(404).send({ error: 'not_media' });
    return { media: r.rows[0] };
  });

  /** Queue the visual index for media that has none (a repair, not a rescan). */
  app.post('/api/v1/media/backfill', { preHandler: requireSession }, async (req) => {
    const out = await backfillMedia(req.user!.tenantId);
    return { ...out, note: 'thumbnails and CLIP vectors are generated in the background' };
  });

  /** How the visual index is doing (shown in the UI alongside the graph status). */
  app.get('/api/v1/media/status', { preHandler: requireSession }, async (req) => {
    const counts = await queryAs<{ kind: string; n: number; frames: number }>(
      req.user!.tenantId,
      `SELECT mi.kind, count(*)::int AS n, coalesce(sum(mi.frames),0)::int AS frames
         FROM media_items mi WHERE mi.tenant_id = $1 GROUP BY 1`,
      [req.user!.tenantId],
    );
    const pending = await queryAs<{ n: number }>(
      req.user!.tenantId,
      `SELECT count(*)::int AS n FROM documents d
        WHERE d.tenant_id = $1 AND d.status = 'indexed'
          AND lower(d.mime_type) ~ '^(image|video)/'
          AND NOT EXISTS (SELECT 1 FROM media_items mi WHERE mi.document_id = d.id)`,
      [req.user!.tenantId],
    );
    return {
      clip: clipStatus(),
      queue: { depth: mediaQueueDepth(), ...mediaQueueStats },
      indexed: counts.rows,
      awaiting_visual_index: pending.rows[0]?.n ?? 0,
    };
  });
}
