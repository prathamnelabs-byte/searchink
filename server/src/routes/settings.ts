/**
 * Settings: one place that shows every source the engine can read from, and
 * whether it is actually working.
 *
 * "Connected" means the engine can read it right now, not that a row exists in
 * a table — a Google Drive token that Google rejects is reported as needing a
 * reconnect rather than as connected, because a green light that lies is worse
 * than an honest amber one.
 */
import type { FastifyInstance } from 'fastify';
import { requireSession } from '../middleware/requestContext.js';
import { readSession } from '../services/session.js';
import { queryAs } from '../db.js';
import { listSources } from '../services/localRoots.js';
import { driveStatus } from '../services/driveSearch.js';
import { listVolumes } from '../services/volumes.js';

interface ConnectorCard {
  key: string;
  name: string;
  kind: 'local' | 'cloud' | 'device';
  status: 'connected' | 'needs_reconnect' | 'paused' | 'not_connected' | 'not_configured';
  detail: string;
  documents: number;
  path?: string | null;
}

export async function settingsRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Set (or clear) this workspace's WhatsApp bridge.
   *
   * A bridge process is logged into one phone, so the URL must belong to the
   * workspace rather than the server. Without this, two accounts on one machine
   * would read the same WhatsApp — one person's chats appearing in another's
   * search results.
   */
  app.post('/api/v1/settings/whatsapp-bridge', { preHandler: requireSession }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const body = (req.body ?? {}) as { url?: string | null };
    const raw = typeof body.url === 'string' ? body.url.trim() : '';
    if (raw) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(raw);
      } catch {
        return reply.code(400).send({ error: 'invalid_url', detail: 'That is not a valid URL.' });
      }
      // Loopback or private host only: a bridge holds a logged-in WhatsApp
      // session, so pointing a workspace at an arbitrary public address would
      // let someone else's server read this workspace's messages.
      const h = parsedUrl.hostname;
      const isLocal = h === '127.0.0.1' || h === 'localhost' || h === '::1'
        || /^10\./.test(h) || /^192\.168\./.test(h)
        || /^172\.(1[6-9]|2\d|3[01])\./.test(h);
      if (!isLocal) {
        return reply.code(400).send({
          error: 'not_local',
          detail: 'The bridge must be on this machine or the local network.',
        });
      }
    }
    await queryAs(
      user.tenantId,
      'UPDATE tenants SET whatsapp_bridge_url = $2 WHERE id = $1',
      [user.tenantId, raw || null],
    );
    return { ok: true, url: raw || null, note: raw ? 'Bridge saved for this workspace.' : 'Bridge cleared.' };
  });

  app.get('/api/v1/settings/whatsapp-bridge', { preHandler: requireSession }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const r = await queryAs<{ whatsapp_bridge_url: string | null }>(
      user.tenantId,
      'SELECT whatsapp_bridge_url FROM tenants WHERE id = $1',
      [user.tenantId],
    );
    const own = r.rows[0]?.whatsapp_bridge_url ?? null;
    return {
      url: own,
      // The env default is shared by the whole server, so it is reported
      // separately rather than presented as this workspace's own bridge.
      server_default: own ? null : (process.env.WHATSAPP_BRIDGE_URL ?? null),
    };
  });

  app.get('/api/v1/settings/connectors', { preHandler: requireSession }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const tenantId = user.tenantId;

    const [sources, drive, volumes, counts, accounts] = await Promise.all([
      listSources(tenantId).catch(() => []),
      driveStatus(tenantId).catch(() => null),
      listVolumes(tenantId).catch(() => []),
      queryAs<{ connector: string | null; n: number }>(
        tenantId,
        `SELECT connector, count(*)::int AS n
           FROM documents
          WHERE tenant_id = $1 AND status = 'indexed'
          GROUP BY connector`,
        [tenantId],
      ).catch(() => ({ rows: [] as Array<{ connector: string | null; n: number }> })),
      queryAs<{ connector: string; email: string | null; status: string }>(
        tenantId,
        'SELECT connector, email, status FROM connector_accounts WHERE tenant_id = $1',
        [tenantId],
      ).catch(() => ({ rows: [] as Array<{ connector: string; email: string | null; status: string }> })),
    ]);

    const perConnector: Record<string, number> = {};
    for (const row of counts.rows) {
      if (row.connector) perConnector[row.connector] = Number(row.n ?? 0);
    }
    const accountOf = (name: string) =>
      accounts.rows.find((a) => a.connector === name) ?? null;

    const cards: ConnectorCard[] = [];

    // Local folders, one card each: a person recognises "Documents (5 files)".
    for (const src of sources as Array<Record<string, unknown>>) {
      // Only real local folders here: a cloud source keeps its own card below,
      // and showing it twice (once as a folder, once as a cloud account) made it
      // look like two separate connections.
      if (String(src.kind ?? 'local') !== 'local') continue;
      const connector = String(src.connector ?? '');
      const paused = String(src.status ?? '') === 'paused';
      cards.push({
        key: connector || String(src.id ?? ''),
        name: String(src.label ?? (connector || 'Local folder')),
        kind: 'local',
        status: paused ? 'paused' : 'connected',
        detail: paused ? 'Paused — new files are not being read' : 'Reading this folder',
        documents: perConnector[connector] ?? 0,
        path: (src.root_path as string | null) ?? null,
      });
    }

    // Google Drive: report what Google will actually accept.
    if (drive) {
      const email = drive.account?.email ?? null;
      cards.push({
        key: 'gdrive',
        name: 'Google Drive',
        kind: 'cloud',
        status: !drive.configured
          ? 'not_configured'
          : drive.connected
            ? 'connected'
            : drive.needs_reconnect
              ? 'needs_reconnect'
              : 'not_connected',
        detail: !drive.configured
          ? 'No OAuth client is set up'
          : drive.connected
            ? `Connected as ${email ?? 'your account'}`
            : (drive.reason ?? 'Not connected'),
        documents: perConnector['gdrive'] ?? 0,
      });
    }

    // Mail and chat: present only when an account exists, otherwise a card that
    // says "not connected" would look like a broken feature rather than an
    // unconfigured one.
    for (const [key, name] of [['gmail', 'Gmail'], ['whatsapp', 'WhatsApp']] as const) {
      const acct = accountOf(key);
      if (!acct) continue;
      const active = acct.status === 'active';
      cards.push({
        key,
        name,
        kind: 'cloud',
        status: active ? 'connected' : 'needs_reconnect',
        detail: acct.email ? `${acct.email}${active ? '' : ' — needs reconnecting'}` : (active ? 'Connected' : 'Needs reconnecting'),
        documents: perConnector[key] ?? 0,
      });
    }

    // Removable and external devices registered with the engine.
    for (const vol of volumes as Array<Record<string, unknown>>) {
      cards.push({
        key: String(vol.id ?? ''),
        name: String(vol.label ?? 'External device'),
        kind: 'device',
        status: String(vol.status ?? '') === 'offline' ? 'paused' : 'connected',
        detail: `${String(vol.drive_type ?? 'device')}${vol.current_letter ? ' · ' + String(vol.current_letter) + ':' : ''}`,
        documents: 0,
        path: (vol.root_path as string | null) ?? null,
      });
    }

    const totals = {
      connectors: cards.length,
      documents: Object.values(perConnector).reduce((a, b) => a + b, 0),
      needs_attention: cards.filter((c) => c.status === 'needs_reconnect' || c.status === 'not_configured').length,
    };

    return { connectors: cards, totals };
  });
}
