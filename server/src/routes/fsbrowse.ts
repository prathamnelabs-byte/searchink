/**
 * Folder browsing for the connect flow.
 *
 * The UI runs in a browser, so it cannot open the OS picker - but the API runs on
 * the same machine as the files, so it can read the real directory tree. These
 * endpoints expose directory NAMES only (never file contents), session-authed,
 * so a user can navigate exactly the folders they see in File Explorer and pick
 * one to index.
 */
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { requireSession } from '../middleware/requestContext.js';

const SUPPORTED = new Set(['.md', '.txt', '.pdf', '.docx', '.xlsx', '.csv', '.json', '.html', '.htm', '.log', '.yaml', '.yml', '.ts', '.js', '.tsx', '.jsx', '.py', '.sql']);
const SKIP = new Set(['node_modules', '.git', '$RECYCLE.BIN', 'System Volume Information', 'AppData', '.cache', 'venv', '.venv', 'dist', 'build', '__pycache__']);

async function listDrives(): Promise<Array<{ name: string; path: string }>> {
  const out: Array<{ name: string; path: string }> = [];
  if (process.platform !== 'win32') return [{ name: '/', path: '/' }];
  for (let c = 65; c <= 90; c++) {
    const root = `${String.fromCharCode(c)}:\\`;
    const ok = await stat(root).then((s) => s.isDirectory()).catch(() => false);
    if (ok) out.push({ name: String.fromCharCode(c) + ':', path: root });
  }
  return out;
}

export async function fsBrowseRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/fs/browse', { preHandler: requireSession }, async (req, reply) => {
    const q = req.query as { path?: string };
    const target = q.path ? path.resolve(q.path) : null;
    if (!target) {
      const drives = await listDrives();
      const home = process.env.USERPROFILE || process.env.HOME || '';
      return { path: null, parent: null, drives, home: home ? home : null,
        shortcuts: home ? [
          { name: 'Documents', path: path.join(home, 'Documents') },
          { name: 'Downloads', path: path.join(home, 'Downloads') },
          { name: 'Desktop', path: path.join(home, 'Desktop') },
        ] : [] };
    }

    const st = await stat(target).catch(() => null);
    if (!st || !st.isDirectory()) return reply.code(404).send({ error: 'not_a_directory', path: target });

    const entries = await readdir(target, { withFileTypes: true }).catch(() => []);
    const dirs: Array<{ name: string; path: string }> = [];
    let files = 0, supported = 0;
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory()) {
        if (SKIP.has(e.name)) continue;
        dirs.push({ name: e.name, path: path.join(target, e.name) });
      } else if (e.isFile()) {
        files++;
        const ext = path.extname(e.name).toLowerCase();
        if (SUPPORTED.has(ext)) supported++;
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    const parent = path.dirname(target);
    return {
      path: target,
      parent: parent === target ? null : parent,
      dirs: dirs.slice(0, 300),
      files_in_folder: files,
      supported_in_folder: supported,
    };
  });
}
