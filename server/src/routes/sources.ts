/**
 * Connected file sources: connect, list, rescan, disconnect.
 *
 *   3.x / 4.x in the plan: a user connects THEIR files, and search spans them.
 *
 *   GET    /api/v1/sources                    both kinds + Drive status
 *   POST   /api/v1/sources/local              connect a folder (scan + watch)
 *   POST   /api/v1/sources/local/:id/rescan   re-walk now
 *   DELETE /api/v1/sources/local/:id          disconnect (index kept)
 *   GET    /api/v1/sources/drive/connect      OAuth start (or what's missing)
 *   GET    /api/v1/sources/drive/callback     OAuth redirect target
 *   POST   /api/v1/sources/drive/sync         pull file metadata into the index
 *   DELETE /api/v1/sources/drive              revoke + forget tokens
 *
 * Search does not depend on any of this being connected: with no sources the
 * engine still answers from whatever is already indexed.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireSession } from '../middleware/requestContext.js';
import { queryAs } from '../db.js';
import {
  addLocalRoot, listSources, removeLocalRoot, scanLocalRoot, startWatcher, stopWatcher,
  pauseLocalRoot, resumeLocalRoot, purgeLocalRootContent, getSource } from '../services/localRoots.js';
import { authorizeUrl, disconnect, exchangeCode, getAccessToken, storeTokens } from '../services/oauth.js';
import { driveConfigured, driveStatus } from '../services/driveSearch.js';
import { driveSetup, saveDriveCredentials, restoreStub, driveCredentialsMasked } from '../services/driveSetup.js';
import { syncDriveFiles } from '../services/driveSync.js';
import { config } from '../config.js';
import { ingestDocument } from '../services/ingest.js';
import { requireFeature } from '../services/access.js';

const CONNECTOR = 'gdrive';

const LocalBody = z.object({
  path: z.string().min(1),
  label: z.string().optional(),
});

export async function sourceRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/sources', { preHandler: requireSession }, async (req) => {
    const tenantId = req.user!.tenantId;
    const [local, drive] = await Promise.all([listSources(tenantId), driveStatus(tenantId)]);
    return {
      local: local.filter((s) => s.kind === 'local' && s.status !== 'disconnected'),
      drive,
      totals: {
        local_sources: local.filter((s) => s.kind === 'local' && s.status !== 'disconnected').length,
        local_files: local.filter((s) => s.kind === 'local').reduce((a, s) => a + (s.file_count ?? 0), 0),
      },
    };
  });

  app.post('/api/v1/sources/local', { preHandler: [requireSession, requireFeature('connect_sources')] }, async (req, reply) => {
    const parsed = LocalBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_body', detail: parsed.error.issues.map((i) => i.message).join('; ') });
    }
    try {
      const out = await addLocalRoot({
        tenantId: req.user!.tenantId,
        ownerId: req.user!.userId,
        rootPath: parsed.data.path,
        label: parsed.data.label,
      });
      return reply.code(201).send({
        source: out.source,
        scan: out.scan,
        access: out.accessManifest,
        note: out.accessManifest.created
          ? 'Wrote _access.json granting you read access to this folder, so its files are searchable by you.'
          : 'Merged your read access into the existing _access.json.',
        watching: true,
      });
    } catch (err) {
      const e = err as Error & { statusCode?: number };
      return reply.code(e.statusCode ?? 500).send({ error: 'connect_failed', detail: e.message });
    }
  });

  app.post('/api/v1/sources/local/:id/rescan', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const scan = await scanLocalRoot(req.user!.tenantId, id);
      return { scan };
    } catch (err) {
      const e = err as Error & { statusCode?: number };
      return reply.code(e.statusCode ?? 500).send({ error: 'rescan_failed', detail: e.message });
    }
  });

  app.post('/api/v1/sources/local/:id/pause', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const source = await pauseLocalRoot(req.user!.tenantId, id);
    if (!source) return reply.code(404).send({ error: 'source_not_found' });
    return { paused: true, source };
  });

  app.post('/api/v1/sources/local/:id/resume', { preHandler: requireSession }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const out = await resumeLocalRoot(req.user!.tenantId, id);
    if (!out.source) return reply.code(404).send({ error: 'source_not_found' });
    return { resumed: true, watching: out.watching, rescan: out.rescan, source: out.source };
  });

  app.delete('/api/v1/sources/local/:id', { preHandler: [requireSession, requireFeature('connect_sources')] }, async (req) => {
    const { id } = req.params as { id: string };
    const tenantId = req.user!.tenantId;
    // Read the connector before the row is touched - the purge needs its name.
    const source = await getSource(tenantId, id);
    const n = await removeLocalRoot(tenantId, id);
    // Disconnecting has to mean the content stops answering searches, otherwise
    // "disconnect" only stops watching while the files stay readable.
    const purged = source
      ? await purgeLocalRootContent({ tenantId, connector: source.connector })
      : { documents: 0, chunks: 0 };
    return {
      disconnected: n > 0, purged,
      note: 'The folder is no longer watched and its indexed content has been removed from search. Reconnecting re-indexes it.',
    };
  });


  /* ---- Drive setup: the app takes the credentials so nobody edits files by hand ---- */

  app.get('/api/v1/sources/drive/setup', { preHandler: requireSession }, async (req) => {
    const st = await driveStatus(req.user!.tenantId);
    const setup = driveSetup();
    return {
      ...setup,
      connected: st.connected,
      account: st.account?.email ?? st.account?.external_account_id ?? null,
      credentials: driveCredentialsMasked(),
    };
  });

  app.post('/api/v1/sources/drive/credentials', { preHandler: requireSession }, async (req, reply) => {
    const body = (req.body ?? {}) as { client_id?: string; client_secret?: string };
    const out = saveDriveCredentials(String(body.client_id ?? ''), String(body.client_secret ?? ''));
    if (!out.ok) return reply.code(400).send(out);
    req.log.info({ backup: out.backup }, 'drive credentials saved');
    return { ...out, note: 'Saved. The engine restarts to load them, then you can connect.' };
  });

  /** Back to the local demo source (useful before real credentials exist). */
  app.post('/api/v1/sources/drive/demo', { preHandler: requireSession }, async (req) => {
    const out = restoreStub();
    req.log.info('drive restored to the local demo stub');
    return { ...out, note: 'Back on the local demo source.' };
  });

  app.get('/api/v1/sources/drive/connect', { preHandler: requireSession }, async (req, reply) => {
    if (!driveConfigured()) {
      const st = await driveStatus(req.user!.tenantId);
      return reply.code(501).send({
        error: 'drive_not_configured',
        detail: 'Google Drive needs an OAuth client. Set these in server/.env and restart:',
        needs: st.needs,
        how: [
          'Google Cloud Console → APIs & Services → Credentials → Create OAuth client ID (Web application)',
          'Enable the Google Drive API for the project',
          'Authorised redirect URI: ' + (config.GOOGLE_REDIRECT_URI || config.OIDC_REDIRECT_URI || 'http://127.0.0.1:8790/api/v1/sources/drive/callback'),
          'Put the client id/secret in server/.env as GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET',
        ],
      });
    }
    const state = `${req.user!.tenantId}:${req.user!.userId}`;
    return { url: authorizeUrl(state), scopes: config.GOOGLE_SCOPES };
  });

  app.get('/api/v1/sources/drive/callback', async (req, reply) => {
    const { code, state, error } = req.query as { code?: string; state?: string; error?: string };
    if (error) return reply.code(400).send({ error: 'drive_denied', detail: error });
    if (!code || !state) return reply.code(400).send({ error: 'missing_code_or_state' });
    const parts = state.split(':');
    const tenantId = parts[0];
    if (!tenantId) return reply.code(400).send({ error: 'bad_state' });
    // The optional third segment lets the Gmail flow share this callback,
    // because Google validates redirect URIs against the registered list.
    const target = parts[2] === 'gmail' ? 'gmail' : CONNECTOR;
    try {
      const tokens = await exchangeCode(code);
      // Who is this Drive? Ask Drive itself (about.user) - one extra call now
      // beats a guessed subject that later cannot be matched to an account.
      let externalAccountId = 'unknown';
      let email: string | null = null;
      try {
        const about = await fetch(target === 'gmail'
          ? 'https://gmail.googleapis.com/gmail/v1/users/me/profile'
          : 
          `${config.GOOGLE_API_BASE}/about?fields=${encodeURIComponent('user(displayName,emailAddress,permissionId)')}`,
          { headers: { authorization: `Bearer ${tokens.access_token}`, accept: 'application/json' } },
        );
        if (about.ok) {
          const body = (await about.json()) as {
            user?: { emailAddress?: string; permissionId?: string; displayName?: string };
            emailAddress?: string;
          };
          // Gmail's profile returns emailAddress at the top level; Drive nests
          // it under `user`.
          email = body.user?.emailAddress ?? body.emailAddress ?? null;
          externalAccountId = body.user?.permissionId ?? body.user?.emailAddress
            ?? body.emailAddress ?? 'unknown';
        }
      } catch {
        // leave the placeholder: the connection still works, the label is generic
      }
      await storeTokens({
        tenantId, connector: target, tokens, externalAccountId, email,
        scopes: (tokens.scope ?? config.GOOGLE_SCOPES).split(/\s+/).filter(Boolean),
      });
      // A mail connection is not a file source: its content arrives as message
      // rows, which have their own tables. Only Drive needs a source row.
      if (target === CONNECTOR) {
        await queryAs(
          tenantId,
          `INSERT INTO file_sources (tenant_id, owner_id, kind, label, connector, status)
           VALUES ($1, NULL, 'google-drive', 'Google Drive', $2, 'active')
           ON CONFLICT (tenant_id, connector) DO UPDATE SET status = 'active'`,
          [tenantId, CONNECTOR],
        ).catch(() => undefined);
      }
      return reply.redirect(target === 'gmail' ? '/?connected=gmail' : '/?connected=drive');
    } catch (err) {
      return reply.code(500).send({ error: 'drive_exchange_failed', detail: (err as Error).message });
    }
  });

  /**
   * Pull Drive file METADATA into the index, so Drive files also answer
   * indexed queries (and survive a Drive outage). Content extraction for
   * Google-native docs is a later task; for now the searchable text is the
   * file's own name plus its owner/type, which is what a file search needs.
   */
  app.post('/api/v1/sources/drive/sync', { preHandler: requireSession }, async (req, reply) => {
    const tenantId = req.user!.tenantId;
    if (!driveConfigured()) return reply.code(501).send({ error: 'drive_not_configured' });
    try {
      const out = await syncDriveFiles({ tenantId });
      if (!out) return reply.code(400).send({ error: 'drive_not_connected' });
      return {
        ...out,
        note: 'incremental by revision; removals detected by comparing against Drive. '
          + 'Drive changes.getStartPageToken tracking is not used yet.',
      };
    } catch (err) {
      return reply.code(502).send({ error: 'drive_sync_failed', detail: (err as Error).message });
    }
  });

  app.delete('/api/v1/sources/drive', { preHandler: requireSession }, async (req) => {
    const tenantId = req.user!.tenantId;
    const n = await disconnect(tenantId, CONNECTOR);
    const purged = await purgeLocalRootContent({ tenantId, connector: CONNECTOR });
    return {
      disconnected: n > 0, purged,
      note: 'Drive is disconnected and its indexed content has been removed from search.',
    };
  });
}
