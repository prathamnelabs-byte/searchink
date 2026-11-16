/**
 * Open / access a search result.
 *
 *   POST /api/v1/open  { document_id }
 *
 * Three real shapes, decided by where the bytes live:
 *   - a connected local folder  -> the absolute path on this machine, opened
 *     with the OS default application
 *   - a Google Drive file       -> Drive's own viewer URL
 *   - anything else indexed     -> the signed download URL from /documents/:id/content
 *
 * The response always says WHICH of the three happened, so the UI can label the
 * action honestly instead of pretending every result is a local file.
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireSession } from '../middleware/requestContext.js';
import { queryAs } from '../db.js';
import { driveLinkFor, driveConfigured } from '../services/driveSearch.js';
import { objectStore } from '../services/objectStore.js';

const Body = z.object({ document_id: z.string().min(1) });

export async function openRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/v1/open', { preHandler: requireSession }, async (req, reply) => {
    const parsed = Body.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_body' });
    const tenantId = req.user!.tenantId;
    const id = parsed.data.document_id;

    // --- Google Drive (live id namespace: drive:<fileId>) ---
    if (id.startsWith('drive:')) {
      const fileId = id.slice('drive:'.length);
      if (!driveConfigured()) return reply.code(501).send({ error: 'drive_not_configured' });
      const url = await driveLinkFor(tenantId, fileId);
      if (!url) return reply.code(404).send({ error: 'drive_file_missing' });
      return { kind: 'drive', url, note: 'Opens in Google Drive.' };
    }

    // --- indexed document ---
    const doc = await queryAs<{ id: string; title: string; path: string; connector: string; object_key: string | null }>(
      tenantId,
      `SELECT id::text, title, path, connector, object_key FROM documents WHERE tenant_id = $1 AND id = $2`,
      [tenantId, id],
    );
    const d = doc.rows[0];
    if (!d) return reply.code(404).send({ error: 'not_found' });

    // a local source contributes an absolute path via its registered root
    if (d.connector.startsWith('local-') || d.connector.startsWith('local:')) {
      const src = await queryAs<{ root_path: string | null }>(
        tenantId,
        `SELECT root_path FROM file_sources WHERE tenant_id = $1 AND connector = $2`,
        [tenantId, d.connector],
      );
      const root = src.rows[0]?.root_path;
      if (root) {
        const abs = path.join(root, ...d.path.split('/'));
        if (fs.existsSync(abs)) {
          try {
            // detached so the API request is not tied to the opened app
            const child = spawn('cmd', ['/c', 'start', '', abs], { detached: true, stdio: 'ignore', windowsHide: true });
            child.unref();
          } catch {
            return reply.code(500).send({ error: 'open_failed' });
          }
          return { kind: 'local', path: abs, opened: true, note: 'Opened with the default application on this machine.' };
        }
      }
    }

    // --- a generated document is a REAL file in the generator's folder ---
    // "Open" on a file the assistant just created should launch it, not hand
    // back a link. The generated tree is Downloads/SearchInk Generated/… and it
    // is not a registered source, so the local-* branch above never sees it.
    if (d.connector === 'generated' && d.path) {
      const abs = path.join(os.homedir(), 'Downloads', ...d.path.split('/'));
      if (fs.existsSync(abs)) {
        try {
          const child = spawn('cmd', ['/c', 'start', '', abs], { detached: true, stdio: 'ignore', windowsHide: true });
          child.unref();
          return { kind: 'local', path: abs, opened: true, note: 'Opened with the default application on this machine.' };
        } catch {
          return reply.code(500).send({ error: 'open_failed' });
        }
      }
    }

    // --- otherwise serve the bytes themselves ---
    // This used to return /documents/:id/content, which answers JSON describing a
    // signed URL — so the browser opened a JSON page and the document never
    // appeared. Resolve the signed URL here and hand back the byte link.
    if (d.object_key) {
      try {
        const url = await objectStore().signedUrl(d.object_key);
        return { kind: 'download', url, note: 'Download link, valid for a few minutes.' };
      } catch {
        /* fall through to the honest failure below */
      }
    }

    return reply.code(404).send({
      error: 'content_unavailable',
      detail: 'This document has no stored bytes and no file on disk to open.',
    });
  });
}
