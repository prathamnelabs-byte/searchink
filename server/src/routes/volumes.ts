/**
 * Removable and external storage endpoints.
 *
 * These back the storage panel in the UI: what is mounted right now, what has
 * been connected before, and the connect/disconnect actions. Disconnecting is a
 * first-class action because it is the honest way to take a drive out of service
 * without deleting what was indexed from it.
 */
import type { FastifyInstance } from 'fastify';
import { requireSession } from '../middleware/requestContext.js';
import {
  bringSourceOnline, connectVolume, listVolumes, syncVolumes,
  takeSourceOffline,
} from '../services/volumes.js';
import { queryAs } from '../db.js';

export async function volumeRoutes(app: FastifyInstance): Promise<void> {
  /** Known volumes, plus the devices mounted right now. */
  app.get('/api/v1/volumes', { preHandler: requireSession }, async (req) => {
    const tenantId = req.user!.tenantId;
    const detected = await syncVolumes(tenantId).catch(() => []);
    const volumes = await listVolumes(tenantId);

    return {
      volumes,
      detected,
      // Reported explicitly so the UI can say "no removable devices found"
      // instead of showing an empty list that looks like a failure.
      detected_count: detected.length,
      removable_count: detected.filter((v) => v.drive_type === 'removable').length,
    };
  });

  /** Re-scan for newly plugged-in devices. */
  app.post('/api/v1/volumes/scan', { preHandler: requireSession }, async (req) => {
    const tenantId = req.user!.tenantId;
    const detected = await syncVolumes(tenantId);
    const volumes = await listVolumes(tenantId);
    return { ok: true, detected_count: detected.length, volumes };
  });

  /** Connect a mounted volume as a searchable source. */
  app.post('/api/v1/volumes/:id/connect', { preHandler: requireSession }, async (req, reply) => {
    const tenantId = req.user!.tenantId;
    const { id } = req.params as { id: string };
    try {
      const out = await connectVolume(tenantId, id, req.user!.userId);
      return { ok: true, ...out };
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode ?? 500;
      return reply.code(status).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  /**
   * Take a volume's documents offline without deleting them.
   *
   * Distinct from removing a source: nothing is un-indexed, so plugging the
   * device back in restores it instantly.
   */
  app.post('/api/v1/volumes/:id/disconnect', { preHandler: requireSession }, async (req, reply) => {
    const tenantId = req.user!.tenantId;
    const { id } = req.params as { id: string };
    const r = await queryAs<{ file_source_id: number | null }>(
      tenantId,
      'SELECT file_source_id FROM storage_volumes WHERE tenant_id = $1 AND id = $2',
      [tenantId, id],
    );
    const src = r.rows[0]?.file_source_id;
    if (!src) return reply.code(404).send({ error: 'that device is not connected as a source' });

    const offline = await takeSourceOffline(tenantId, String(src));
    return { ok: true, documents_offline: offline, note: 'documents are marked offline, not deleted' };
  });

  /** Bring a disconnected volume's documents back. */
  app.post('/api/v1/volumes/:id/reconnect', { preHandler: requireSession }, async (req, reply) => {
    const tenantId = req.user!.tenantId;
    const { id } = req.params as { id: string };
    const r = await queryAs<{ file_source_id: number | null; status: string }>(
      tenantId,
      'SELECT file_source_id, status FROM storage_volumes WHERE tenant_id = $1 AND id = $2',
      [tenantId, id],
    );
    const row = r.rows[0];
    if (!row?.file_source_id) return reply.code(404).send({ error: 'that device is not connected as a source' });
    if (row.status !== 'online') {
      return reply.code(409).send({ error: 'that device is not plugged in right now' });
    }
    const back = await bringSourceOnline(tenantId, String(row.file_source_id));
    return { ok: true, documents_restored: back };
  });
}
