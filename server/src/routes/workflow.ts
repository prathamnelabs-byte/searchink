/**
 * Workflow endpoints: change tracking, scheduled sharing, meeting notes,
 * Obsidian vaults and per-source refresh.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireSession } from '../middleware/requestContext.js';
import { queryAs } from '../db.js';
import {
  acknowledgeEntry, addParty, createChangeDocument, deleteChangeDocument,
  detectChanges, getChangeDocument, linkDocument, listChangeDocuments, unlinkDocument,
} from '../services/changes.js';
import {
  createSchedule, deliveryHistory, listSchedules, runDueDeliveries, setScheduleStatus,
} from '../services/deliveries.js';
import {
  addAction, createMeeting, extractFromDocument, getMeeting, listMeetings,
  openActions, setActionStatus,
} from '../services/meetings.js';
import { detectVault } from '../services/obsidian.js';
import { indexVault, relatedNotes } from '../services/obsidianVault.js';
import { listSourceRefresh, refreshHistory, runDueRefreshes, setSourceRefresh } from '../services/refresh.js';
import { requireFeature } from '../services/access.js';

export async function workflowRoutes(app: FastifyInstance): Promise<void> {
  // ------------------------------------------------ change documents
  app.get('/api/v1/changes', { preHandler: [requireSession, requireFeature('change_tracking')] }, async (req) => {
    const items = await listChangeDocuments(req.user!.tenantId, req.user!.userId);
    return { items };
  });

  app.post('/api/v1/changes', { preHandler: requireSession }, async (req, reply) => {
    const parsed = z.object({
      title: z.string().min(1).max(160),
      note: z.string().max(1000).optional(),
      document_ids: z.array(z.string()).max(200).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'title is required' });

    const out = await createChangeDocument({
      tenantId: req.user!.tenantId,
      userId: req.user!.userId,
      title: parsed.data.title,
      note: parsed.data.note,
      documentIds: parsed.data.document_ids ?? [],
    });
    // Baseline every linked document immediately, so the viewer opens on a
    // known state rather than an empty history.
    await detectChanges(req.user!.tenantId, out.id);
    return out;
  });

  app.get('/api/v1/changes/:id', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const out = await getChangeDocument(req.user!.tenantId, id);
    if (!out) return reply.code(404).send({ error: 'not found' });
    return out;
  });

  app.post('/api/v1/changes/:id/detect', { preHandler: requireSession }, async (req) => {
    const { id } = req.params as { id: string };
    const written = await detectChanges(req.user!.tenantId, id);
    const out = await getChangeDocument(req.user!.tenantId, id);
    return { new_entries: written, document: out };
  });

  app.post('/api/v1/changes/:id/link', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = z.object({ document_id: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'document_id is required' });
    await linkDocument(req.user!.tenantId, id, parsed.data.document_id);
    await detectChanges(req.user!.tenantId, id);
    return { ok: true };
  });

  app.post('/api/v1/changes/:id/unlink', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = z.object({ document_id: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'document_id is required' });
    await unlinkDocument(req.user!.tenantId, id, parsed.data.document_id);
    return { ok: true };
  });

  app.post('/api/v1/changes/:id/party', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = z.object({
      principal: z.string().min(3).max(200),
      role: z.enum(['owner', 'party']).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'principal is required' });
    await addParty(req.user!.tenantId, id, parsed.data.principal, parsed.data.role ?? 'party');
    return { ok: true };
  });

  app.post('/api/v1/changes/ack', { preHandler: requireSession }, async (req, reply) => {
    const parsed = z.object({ entry_id: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'entry_id is required' });
    const n = await acknowledgeEntry(req.user!.tenantId, parsed.data.entry_id, req.user!.email);
    return { ok: true, acknowledged: n };
  });

  app.delete('/api/v1/changes/:id', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const ok = await deleteChangeDocument(req.user!.tenantId, id, req.user!.userId);
    if (!ok) return reply.code(403).send({ error: 'only the creator can delete this' });
    return { ok: true };
  });

  // ------------------------------------------------ scheduled sharing
  app.get('/api/v1/deliveries', { preHandler: requireSession }, async (req) => {
    const items = await listSchedules(req.user!.tenantId, req.user!.userId);
    return { items, transport_configured: !!process.env.DELIVERY_WEBHOOK_URL };
  });

  app.post('/api/v1/deliveries', { preHandler: [requireSession, requireFeature('schedule')] }, async (req, reply) => {
    const parsed = z.object({
      document_id: z.string().min(1),
      channel: z.enum(['email', 'whatsapp', 'export']),
      recipient: z.string().min(1).max(200),
      cadence: z.enum(['once', 'daily', 'weekly', 'monthly']),
      scheduled_for: z.string().optional(),
      note: z.string().max(500).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'document_id, channel, recipient and cadence are required' });

    const out = await createSchedule({
      tenantId: req.user!.tenantId,
      userId: req.user!.userId,
      documentId: parsed.data.document_id,
      channel: parsed.data.channel,
      recipient: parsed.data.recipient,
      cadence: parsed.data.cadence,
      scheduledFor: parsed.data.scheduled_for ?? null,
      note: parsed.data.note ?? null,
    });
    return { ok: true, ...out };
  });

  app.post('/api/v1/deliveries/:id/status', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = z.object({ status: z.enum(['active', 'paused', 'done']) }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'status is required' });
    const n = await setScheduleStatus(req.user!.tenantId, id, req.user!.userId, parsed.data.status);
    return { ok: true, updated: n };
  });

  app.get('/api/v1/deliveries/:id/history', { preHandler: requireSession }, async (req) => {
    const { id } = req.params as { id: string };
    return { items: await deliveryHistory(req.user!.tenantId, id) };
  });

  /** Run anything due right now - so scheduling is testable without waiting. */
  app.post('/api/v1/deliveries/run-due', { preHandler: requireSession }, async () => {
    return runDueDeliveries();
  });

  // --------------------------------------------------- meeting notes
  app.get('/api/v1/meetings', { preHandler: requireSession }, async (req) => {
    const [items, actions] = await Promise.all([
      listMeetings(req.user!.tenantId),
      openActions(req.user!.tenantId),
    ]);
    return { items, open_actions: actions };
  });

  app.post('/api/v1/meetings', { preHandler: requireSession }, async (req, reply) => {
    const parsed = z.object({
      title: z.string().min(1).max(200),
      occurred_at: z.string().optional(),
      source_document_id: z.string().optional(),
      attendees: z.array(z.string()).max(50).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'title is required' });

    const out = await createMeeting({
      tenantId: req.user!.tenantId,
      userId: req.user!.userId,
      title: parsed.data.title,
      occurredAt: parsed.data.occurred_at ?? null,
      sourceDocumentId: parsed.data.source_document_id ?? null,
      attendees: parsed.data.attendees ?? [],
    });

    // Enrich when the note is already indexed. Failing here must not lose the
    // meeting, so the reason is returned rather than thrown.
    const extraction = await extractFromDocument(req.user!.tenantId, out.id).catch((err) => ({
      summary: null, actions_added: 0, reason: err instanceof Error ? err.message : String(err),
    }));
    return { ok: true, ...out, extraction };
  });

  app.get('/api/v1/meetings/:id', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const out = await getMeeting(req.user!.tenantId, id);
    if (!out) return reply.code(404).send({ error: 'not found' });
    return out;
  });

  app.post('/api/v1/meetings/:id/action', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = z.object({
      text: z.string().min(2).max(500),
      owner: z.string().max(120).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'text is required' });
    const out = await addAction(req.user!.tenantId, id, parsed.data.text, parsed.data.owner ?? null);
    return { ok: true, ...out };
  });

  app.post('/api/v1/meetings/action/status', { preHandler: requireSession }, async (req, reply) => {
    const parsed = z.object({
      action_id: z.string().min(1),
      status: z.enum(['open', 'done', 'dropped']),
    }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'action_id and status are required' });
    const n = await setActionStatus(req.user!.tenantId, parsed.data.action_id, parsed.data.status);
    return { ok: true, updated: n };
  });

  // -------------------------------------------------------- obsidian
  /** Vaults, their index state, and what the structure looks like. */
  app.get('/api/v1/obsidian', { preHandler: requireSession }, async (req) => {
    const tenantId = req.user!.tenantId;
    const vaults = await queryAs<{
      id: string; label: string; root_path: string; note_count: number; link_count: number;
      indexed_at: string | null; last_error: string | null;
    }>(
      tenantId,
      `SELECT id::text AS id, label, root_path, note_count, link_count,
              to_char(indexed_at, 'YYYY-MM-DD"T"HH24:MI:SSOF') AS indexed_at, last_error
         FROM obsidian_vaults WHERE tenant_id = $1 ORDER BY created_at DESC`,
      [tenantId],
    );
    const totals = await queryAs<{ notes: string; links: string; unresolved: string; tags: string }>(
      tenantId,
      `SELECT
         (SELECT count(*) FROM obsidian_notes WHERE tenant_id = $1)::text AS notes,
         (SELECT count(*) FROM obsidian_links l JOIN documents d ON d.id = l.from_document_id AND d.status = 'indexed' WHERE l.tenant_id = $1)::text AS links,
         (SELECT count(*) FROM obsidian_links l JOIN documents d ON d.id = l.from_document_id AND d.status = 'indexed' WHERE l.tenant_id = $1 AND l.to_document_id IS NULL)::text AS unresolved,
         (SELECT count(*) FROM obsidian_tags t JOIN documents d ON d.id = t.document_id AND d.status = 'indexed' WHERE t.tenant_id = $1)::text AS tags`,
      [tenantId],
    );
    const t = totals.rows[0];
    // Structure the page can draw: the notes everything links to, and the notes
    // nothing links to at all. Both are cheap aggregate queries over the graph
    // tables and both answer the question a vault owner actually asks.
    const hubs = await queryAs<{ title: string; links: string }>(
      tenantId,
      `SELECT n.title, count(*)::text AS links
         FROM obsidian_notes n
         JOIN obsidian_links l ON l.to_document_id = n.document_id AND l.tenant_id = n.tenant_id
        WHERE n.tenant_id = $1
        GROUP BY n.document_id, n.title
        ORDER BY count(*) DESC, n.title LIMIT 8`,
      [tenantId],
    );
    const orphans = await queryAs<{ id: string; title: string; path: string | null }>(
      tenantId,
      `SELECT n.document_id::text AS id, n.title, n.rel_path AS path
         FROM obsidian_notes n
        WHERE n.tenant_id = $1
          AND NOT EXISTS (SELECT 1 FROM obsidian_links a WHERE a.to_document_id = n.document_id)
          AND NOT EXISTS (SELECT 1 FROM obsidian_links b WHERE b.from_document_id = n.document_id)
        ORDER BY n.title LIMIT 12`,
      [tenantId],
    );
    return {
      vaults: vaults.rows,
      hubs: hubs.rows.map((h) => ({ title: h.title, links: Number(h.links) })),
      orphans: orphans.rows,
      connected: vaults.rows.length,
      notes: Number(t?.notes ?? 0),
      links: Number(t?.links ?? 0),
      unresolved: Number(t?.unresolved ?? 0),
      tags: Number(t?.tags ?? 0),
    };
  });

  /** Validate a folder before connecting it. */
  app.post('/api/v1/obsidian/check', { preHandler: requireSession }, async (req, reply) => {
    const parsed = z.object({ path: z.string().min(3) }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'path is required' });
    return detectVault(parsed.data.path);
  });

  /**
   * Connect a vault and index it.
   *
   * Indexing runs in the background: a 2,000-note vault is thousands of embeds,
   * and holding an HTTP request open for that is how a UI times out and a user
   * connects the same vault three times.
   */
  app.post('/api/v1/obsidian/connect', { preHandler: requireSession }, async (req, reply) => {
    const parsed = z.object({
      path: z.string().min(3),
      label: z.string().max(80).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'path is required' });

    const tenantId = req.user!.tenantId;
    const userId = req.user!.userId;
    const info = await detectVault(parsed.data.path);
    if (!info.valid) return reply.code(400).send({ error: info.reason ?? 'invalid vault path', info });
    if (!info.notes) return reply.code(400).send({ error: 'no markdown notes found in that folder', info });

    const created = await queryAs<{ id: string }>(
      tenantId,
      `INSERT INTO obsidian_vaults (tenant_id, user_id, root_path, label)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (tenant_id, root_path) DO UPDATE SET label = EXCLUDED.label
       RETURNING id::text AS id`,
      [tenantId, userId, parsed.data.path, parsed.data.label?.trim() || `Obsidian: ${parsed.data.path.split(/[\\/]/).filter(Boolean).pop()}`],
    );
    const vaultId = created.rows[0]!.id;

    void indexVault({ tenantId, userId, vaultId })
      .then((r) => console.log(`[obsidian] indexed ${r.notes} notes, ${r.links} links (${r.unresolved} unresolved), ${r.tags} tags`))
      .catch((err) => console.error('[obsidian] index failed:', err instanceof Error ? err.message : err));

    return { ok: true, vault_id: vaultId, info, status: 'indexing' };
  });

  /** Re-index a vault (after editing notes, or a first index that failed). */
  app.post('/api/v1/obsidian/reindex', { preHandler: requireSession }, async (req, reply) => {
    const parsed = z.object({ vault_id: z.string().uuid().optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'invalid vault id' });
    const tenantId = req.user!.tenantId;
    const userId = req.user!.userId;

    const vaults = await queryAs<{ id: string }>(
      tenantId,
      parsed.data.vault_id
        ? `SELECT id::text AS id FROM obsidian_vaults WHERE tenant_id = $1 AND id = $2`
        : `SELECT id::text AS id FROM obsidian_vaults WHERE tenant_id = $1 ORDER BY created_at DESC`,
      parsed.data.vault_id ? [tenantId, parsed.data.vault_id] : [tenantId],
    );
    if (!vaults.rows.length) return reply.code(404).send({ error: 'no vault connected' });

    for (const v of vaults.rows) {
      void indexVault({ tenantId, userId, vaultId: v.id })
        .catch((err) => console.error('[obsidian] reindex failed:', err instanceof Error ? err.message : err));
    }
    return { ok: true, queued: vaults.rows.length };
  });

  /** Disconnect a vault: its notes leave the index. */
  app.delete('/api/v1/obsidian/:id', { preHandler: requireSession }, async (req, reply) => {
    const id = String((req.params as { id?: string }).id ?? '');
    const tenantId = req.user!.tenantId;
    const gone = await queryAs<{ id: string }>(
      tenantId,
      `DELETE FROM obsidian_vaults WHERE tenant_id = $1 AND id = $2 RETURNING id::text AS id`,
      [tenantId, id],
    );
    if (!gone.rows.length) return reply.code(404).send({ error: 'vault not found' });
    await queryAs(
      tenantId,
      `UPDATE documents SET status = 'deleted'
        WHERE tenant_id = $1 AND connector = 'obsidian' AND external_id LIKE $2`,
      [tenantId, `vault-${id}-%`],
    );
    return { ok: true };
  });

  /** Notes linked to this one, in either direction, ACL-checked. */
  app.get('/api/v1/obsidian/related', { preHandler: requireSession }, async (req, reply) => {
    const q = req.query as { document_id?: string; limit?: string };
    if (!q.document_id) return reply.code(400).send({ error: 'document_id_required' });
    const items = await relatedNotes(
      req.user!.tenantId,
      q.document_id,
      req.principals?.principals ?? [],
      Math.min(Number(q.limit ?? 8) || 8, 25),
    );
    return { items };
  });


  // --------------------------------------------------------- refresh
  app.get('/api/v1/refresh', { preHandler: requireSession }, async (req) => {
    const items = await listSourceRefresh(req.user!.tenantId);
    return { items };
  });

  app.post('/api/v1/refresh/:id', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = z.object({
      interval_minutes: z.coerce.number().int().min(1).max(10080),
      mode: z.enum(['scan', 'pause']).optional(),
    }).safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'interval_minutes is required (1-10080)' });
    return setSourceRefresh(req.user!.tenantId, id, parsed.data.interval_minutes, parsed.data.mode ?? 'scan');
  });

  app.get('/api/v1/refresh/:id/history', { preHandler: requireSession }, async (req) => {
    const { id } = req.params as { id: string };
    return { items: await refreshHistory(req.user!.tenantId, id) };
  });

  app.post('/api/v1/refresh/run-due', { preHandler: requireSession }, async () => {
    return runDueRefreshes();
  });
}
