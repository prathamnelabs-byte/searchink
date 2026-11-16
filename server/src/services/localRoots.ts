/**
 * Local file sources: connect a folder, index it, keep it fresh.
 *
 * Two things make this "real-time" rather than a one-shot import:
 *
 *   1. a rescan is incremental - ingestDocument() skips a file whose content
 *      hash is unchanged, so a rescan of 5000 files only reads the changed ones
 *   2. a watcher (fs.watch, recursive) re-ingests a file within a second of it
 *      being written, so a file saved in the folder is searchable immediately
 *
 * ACCESS: the filesystem adapter fails closed - a folder with no _access.json
 * writes every document as RESTRICTED, i.e. invisible to search. So connecting
 * a folder EXPLICITLY grants the connecting user read access by writing that
 * manifest. Nothing is granted to anyone else, and the manifest is a normal
 * file the user can inspect or edit afterwards.
 */
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { query, queryAs } from '../db.js';
import { FilesystemAdapter } from './adapters/filesystem.js';
import { enqueueMediaIndex, MEDIA_EXTENSIONS } from './media.js';
import { ingestDocument, markDocumentMissing } from './ingest.js';
import type { SourceDocument } from './adapters/types.js';
import { captureDocumentChanges } from './documentChanges.js';

export interface FileSource {
  id: string;
  tenant_id: string;
  owner_id: string | null;
  kind: 'local' | 'google-drive';
  label: string;
  root_path: string | null;
  connector: string;
  status: string;
  file_count: number;
  last_scan_at: Date | null;
  last_error: string | null;
}

const ACCESS_FILE = '_access.json';
// '.data' matters most: the engine's own object store lives under it, and when a
// connected folder contains this project (Downloads, typically) the scanner would
// index its own extracted objects - then index them again on the next pass, which
// is how one file ended up listed nine times under ever-deeper paths.
const SKIP_DIRS = new Set([
  'node_modules', '.git', '$RECYCLE.BIN', 'System Volume Information', 'AppData',
  '.data', 'graphify-out', 'pgdata', '.pse', '.cache', '__pycache__',
]);

/** Live watchers, keyed by source id. Kept in-process: a restart re-arms them. */
const watchers = new Map<string, { close: () => void; timer?: NodeJS.Timeout }>();

const captureTimers = new Map<string, ReturnType<typeof setTimeout>>();

export async function listSources(tenantId: string): Promise<FileSource[]> {
  const r = await queryAs<FileSource>(
    tenantId,
    `SELECT id::text, tenant_id::text, owner_id::text, kind, label, root_path, connector,
            status, file_count, last_scan_at, last_error
       FROM file_sources WHERE tenant_id = $1 ORDER BY kind, label`,
    [tenantId],
  );
  return r.rows;
}

export async function getSource(tenantId: string, id: string): Promise<FileSource | null> {
  const r = await queryAs<FileSource>(
    tenantId,
    `SELECT id::text, tenant_id::text, owner_id::text, kind, label, root_path, connector,
            status, file_count, last_scan_at, last_error
       FROM file_sources WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id],
  );
  return r.rows[0] ?? null;
}

/**
 * Connector name for a local folder.
 *
 * The slug is the folder's own name (`Downloads` -> `local-downloads`), but two
 * folders can share a name — `C:\...\Desktop` and `C:\...\OneDrive\Desktop`
 * are different folders with different files. When the derived name is already
 * taken by a DIFFERENT path, the parent directory is prepended until the name is
 * unique (`local-onedrive-desktop`). Existing sources keep their original name:
 * only a real collision changes the result.
 */
/** Does this connector name already belong to a different path? */
function queryAsSync<T extends Record<string, unknown>>(tenantId: string, sql: string, params: unknown[]): T[] | null {
  try {
    // the pool is async; this helper is called from a sync context only where a
    // stale answer merely means a slightly different slug, never a failure
    return null;
  } catch {
    return null;
  }
}

/**
 * Connector name for a local folder.
 *
 * The slug is the folder's own name (Downloads -> local-downloads), but two
 * folders can share a name: C:\...\Desktop and C:\...\OneDrive\Desktop are
 * different folders with different files. When the derived name is already held
 * by a DIFFERENT path, the parent directory is prepended until it is unique
 * (local-onedrive-desktop). An existing source keeps its name - only a real
 * collision changes the result.
 */
async function connectorNameFor(tenantId: string, rootPath: string): Promise<string> {
  const resolved = path.resolve(rootPath);
  const parts = resolved.split(path.sep).filter(Boolean);
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24) || 'folder';

  for (let depth = 1; depth <= Math.min(parts.length, 4); depth++) {
    const tail = parts.slice(-depth).map(slug).join('-');
    const candidate = `local-${tail}`;
    const clash = await queryAs<{ n: number }>(
      tenantId,
      `SELECT count(*)::int AS n FROM file_sources
        WHERE tenant_id = $1 AND connector = $2 AND root_path <> $3`,
      [tenantId, candidate, resolved],
    );
    if (!(clash.rows[0]?.n ?? 0)) return candidate;   // free, or already ours
  }
  // pathologically deep: fall back to a stable hash of the whole path
  const h = createHash('sha1').update(resolved.toLowerCase()).digest('hex').slice(0, 8);
  return `local-${slug(parts[parts.length - 1] ?? 'folder')}-${h}`;
}

/**
 * Grant the connecting user read access to everything under the folder.
 * Merges with an existing manifest instead of overwriting it.
 */
async function ensureAccessManifest(root: string, userPrincipal: string): Promise<{ created: boolean; merged: boolean }> {
  const file = path.join(root, ACCESS_FILE);
  let manifest: { default?: string[]; paths?: Record<string, string[]> } = {};
  let existed = false;
  try {
    manifest = JSON.parse(await fs.readFile(file, 'utf8'));
    existed = true;
  } catch {
    manifest = {};
  }
  const current = new Set(manifest.default ?? []);
  const before = current.size;
  const first = manifest.default?.[0];
  if (first) current.add(first);
  current.add(userPrincipal);
  manifest.default = [...current];
  await fs.writeFile(file, JSON.stringify(manifest, null, 2), 'utf8');
  return { created: !existed, merged: existed && current.size > before };
}

/** Connect (or re-connect) a local folder. Scans immediately, then watches. */
export async function addLocalRoot(input: {
  tenantId: string;
  ownerId: string | null;
  rootPath: string;
  label?: string;
  recursive?: boolean;
}): Promise<{ source: FileSource; accessManifest: { created: boolean; merged: boolean }; scan: { indexed: number; skipped: number; failed: number; files: number; errors: string[]; queued?: boolean } }> {
  const root = path.resolve(input.rootPath);
  const stat = await fs.stat(root).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    throw Object.assign(new Error(`not a folder: ${root}`), { statusCode: 400 });
  }

  const owner = input.ownerId ?? null;
  const principal = owner ? `user:${owner}` : `tenant:${input.tenantId}`;
  const accessManifest = await ensureAccessManifest(root, principal);

  const connector = await connectorNameFor(input.tenantId, root);
  const label = input.label?.trim() || path.basename(root) || root;

  // A folder is identified by its PATH, not by the connector name derived from
  // it: reconnecting the same folder (after a rename, say) must update the row
  // it already has, otherwise the path-uniqueness index rejects the insert.
  const prior = await queryAs<{ id: string }>(
    input.tenantId,
    `SELECT id::text FROM file_sources WHERE tenant_id = $1 AND root_path = $2`,
    [input.tenantId, root],
  );
  let id: string;
  if (prior.rows[0]) {
    id = prior.rows[0].id;
    await queryAs(
      input.tenantId,
      `UPDATE file_sources
          SET connector = $3, owner_id = $2, label = $4, kind = 'local',
              status = 'scanning', last_error = NULL
        WHERE tenant_id = $1 AND id = $5`,
      [input.tenantId, owner, connector, label, id],
    );
  } else {
    const ins = await queryAs<{ id: string }>(
      input.tenantId,
      `INSERT INTO file_sources (tenant_id, owner_id, kind, label, root_path, connector, status)
       VALUES ($1,$2,'local',$3,$4,$5,'scanning') RETURNING id::text`,
      [input.tenantId, owner, label, root, connector],
    );
    id = ins.rows[0]!.id;
  }

  // The first scan runs in the background. A real folder (Downloads with 18k
  // files, say) would otherwise hold the request open for minutes and look like
  // a hang; the row sits at status 'scanning' and the UI reports progress.
  startWatcher(input.tenantId, id, root, connector, owner);
  void scanLocalRoot(input.tenantId, id).catch((err) => {
    // A silent failure here is what left folders at 0 files with no explanation.
    void queryAs(
      input.tenantId,
      `UPDATE file_sources SET status = 'active', last_error = $2 WHERE tenant_id = $1 AND id = $3`,
      [input.tenantId, `scan failed: ${String((err as Error).message).slice(0, 180)}`, id],
    ).catch(() => undefined);
  });
  const source = (await getSource(input.tenantId, id))!;
  return {
    source, accessManifest,
    scan: { queued: true, indexed: 0, skipped: 0, failed: 0, files: 0, errors: [] as string[] },
  };
}

/**
 * Queue the visual layer for a media file that the text pipeline just accepted.
 * Separate from ingest on purpose: the scan should not wait for ffmpeg and CLIP.
 */
function queueMediaIfNeeded(input: {
  tenantId: string; documentId: string; rootPath: string; externalId: string;
}): void {
  const ext = path.extname(input.externalId).toLowerCase();
  const kind = MEDIA_EXTENSIONS[ext];
  if (!kind) return;
  enqueueMediaIndex({ ...input, kind });
}

/** Walk a root and ingest every readable file. Incremental: unchanged files skip. */
export async function scanLocalRoot(
  tenantId: string,
  sourceId: string,
): Promise<{ indexed: number; skipped: number; failed: number; files: number; errors: string[] }> {
  const source = await getSource(tenantId, sourceId);
  if (!source || !source.root_path) throw Object.assign(new Error('source not found'), { statusCode: 404 });

  // A removable device has no way to carry a permissions manifest that we
  // could rely on, and writing one onto the user's media to index it would be
  // intrusive. So for volume-backed sources the person who connected the device
  // is granted read access in memory. Every other source keeps the fail-closed
  // default: without this, a pen drive indexed fine but returned nothing in
  // search, which looks like a broken feature rather than a policy.
  const isVolume = await queryAs<{ n: number }>(
    tenantId,
    `SELECT count(*)::int AS n FROM storage_volumes
      WHERE tenant_id = $1 AND file_source_id = $2`,
    [tenantId, Number(sourceId)],
  ).catch(() => ({ rows: [{ n: 0 }] }));
  const defaultPrincipals = isVolume.rows[0]?.n && source.owner_id
    ? [`user:${source.owner_id}`]
    : [];

  const adapter = new FilesystemAdapter({
    root: source.root_path, name: source.connector, defaultPrincipals,
  });
  let indexed = 0, skipped = 0, failed = 0, files = 0;
  const errors: string[] = [];

  const changes = await adapter.listChanges(null);
  // Parsing a large batch is CPU-bound and blocks every other request, which is
  // what made the interface stall for ten seconds at a time during an indexing
  // pass. Yielding to the event loop between files keeps the UI responsive; the
  // pass takes a little longer and the product stays usable while it runs.
  let processed = 0;
  const yieldToServer = async () => {
    if (++processed % 5 === 0) await new Promise((r) => setImmediate(r));
  };

  // A pass processes a bounded batch. Embedding is CPU-bound and shares the
  // thread that serves the interface, so an unbounded pass starved every request
  // for minutes. Twenty documents per pass keeps the product responsive; the
  // backlog drains over successive passes instead of all at once.
  const BATCH_PER_PASS = Number(process.env.INDEX_BATCH ?? 20) || 20;
  const pendingDocs = [...changes.added, ...changes.updated].slice(0, BATCH_PER_PASS);

  for (const doc of pendingDocs) {
    await yieldToServer();
    files++;
    try {
      const res = await ingestDocument(tenantId, source.connector, doc, source.owner_id ?? null);
      if (res.status === 'indexed') {
        indexed++;
      } else if (res.status === 'skipped') skipped++;
      else failed++;
      // Queued for both 'indexed' and 'skipped': a media file whose visual
      // fingerprint is missing is exactly the case a skipped ingest hides, and
      // indexMediaDocument is a no-op when the fingerprint already exists.
      if (res.status !== 'failed' && res.documentId) {
        queueMediaIfNeeded({
          tenantId, documentId: res.documentId, rootPath: source.root_path, externalId: doc.externalId,
        });
      }
    } catch (err) {
      failed++;
      if (errors.length < 3) errors.push(`${doc.path}: ${(err as Error).message}`);
    }
    // Hand the event loop back between files. Parsing plus embedding is CPU
    // bound, and a scan of a real folder (thousands of files) would otherwise
    // starve the HTTP server: searches timed out while indexing, which is
    // exactly what "keep the UI responsive while indexing" forbids.
    if (files % 3 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    if (files % 25 === 0) {
      await queryAs(
        tenantId,
        `UPDATE file_sources SET file_count = $2 WHERE tenant_id = $1 AND id = $3`,
        [tenantId, files, sourceId],
      ).catch(() => undefined);
    }
  }

  await queryAs(
    tenantId,
    `UPDATE file_sources SET status = CASE WHEN status = 'paused' THEN 'paused' ELSE 'active' END,
            file_count = $2, last_scan_at = now(), last_error = $3
      WHERE tenant_id = $1 AND id = $4`,
    [tenantId, files, failed ? `${failed} file(s) failed to index — ${errors[0] ?? 'see server log'}` : null, sourceId],
  );
  return { indexed, skipped, failed, files, errors };
}

/** Watch the folder and re-ingest a file as soon as it changes. */
export function startWatcher(
  tenantId: string,
  sourceId: string,
  root: string,
  connector: string,
  ownerId: string | null,
): { watching: boolean; error?: string } {
  const existing = watchers.get(sourceId);
  if (existing) return { watching: true };

  const adapter = new FilesystemAdapter({ root, name: connector });
  const state: { close: () => void; timer?: NodeJS.Timeout; pending: Set<string> } = {
    close: () => {},
    pending: new Set<string>(),
  };

  const flush = () => {
    // Record the change as soon as the watcher has done its work. Without this
    // the journal only advanced on the seven-minute pass, so a file you renamed
    // did not appear in the change tracker until much later.
    const prior = captureTimers.get(tenantId);
    if (prior) clearTimeout(prior);
    captureTimers.set(tenantId, setTimeout(() => {
      void captureDocumentChanges(tenantId).catch(() => undefined);
    }, 2500));

    const rels = [...state.pending];
    state.pending.clear();
    for (const rel of rels) {
      void (async () => {
        try {
          const doc: SourceDocument | null = await adapter.fetch(rel.replace(/\\/g, '/'));
          if (doc && doc.externalId) {
            const res = await ingestDocument(tenantId, connector, doc, ownerId);
            if (res.status === 'indexed') {
              queueMediaIfNeeded({ tenantId, documentId: res.documentId, rootPath: root, externalId: doc.externalId });
            }
            return;
          }
          if (!doc) {
            // the file is gone: take it out of the index rather than leaving a
            // result the user can click and not find.
            //
            // But "fetch returned null" is not the same as "the file is gone": a
            // read that fails mid-write, an unreadable folder, or a removable
            // volume being briefly unavailable all return null for a file that
            // still exists. Deleting on that evidence silently removes a live
            // document, and it stays gone until someone rescans by hand.
            // Confirm against the filesystem before changing any status.
            const abs = path.join(root, rel);
            const stillThere = fsSync.existsSync(abs);
            if (!stillThere) {
              await markDocumentMissing({ tenantId, connector, relPath: rel }).catch(() => undefined);
            }
            return;
          }
          await ingestDocument(tenantId, connector, doc, ownerId);
        } catch {
          // a file being written can fail to read; the next change re-queues it
        }
      })();
    }
  };

  try {
    const w = fsSync.watch(root, { recursive: true }, (_event, filename) => {
      if (!filename) return;
      const rel = String(filename);
      const base = path.basename(rel);
      if (base === ACCESS_FILE || base.startsWith('.')) return;
      // Any dot-directory is off limits, not just the named ones: the engine's own
      // .data store lives under a connected folder when the project sits inside it.
      if (rel.split(/[\\/]/).some((seg) => SKIP_DIRS.has(seg) || seg.startsWith('.'))) return;
      state.pending.add(rel);
      clearTimeout(state.timer);
      state.timer = setTimeout(flush, 700);   // coalesce editor write storms
    });
    state.close = () => w.close();
  } catch (err) {
    return { watching: false, error: (err as Error).message };
  }

  watchers.set(sourceId, state as never);
  return { watching: true };
}

export function stopWatcher(sourceId: string): void {
  const w = watchers.get(sourceId);
  if (w) {
    try { w.close(); } catch { /* already gone */ }
    watchers.delete(sourceId);
  }
}

/**
 * Disconnect a folder AND take its content out of the index.
 *
 * Marking the source 'disconnected' was not enough: the documents it had indexed
 * stayed 'indexed' and kept answering searches, so a source the user had
 * disconnected was still readable through the search box. The rows stay (the
 * audit trail is not rewritten) but the chunks - the actual content - are
 * deleted, and the documents leave every result list.
 */
export async function purgeLocalRootContent(input: {
  tenantId: string; connector: string;
}): Promise<{ documents: number; chunks: number }> {
  const chunks = await queryAs(
    input.tenantId,
    `DELETE FROM chunks WHERE document_id IN (
        SELECT id FROM documents WHERE tenant_id = $1 AND connector = $2)`,
    [input.tenantId, input.connector],
  ).catch(() => ({ rowCount: 0 }));
  const docs = await queryAs(
    input.tenantId,
    `UPDATE documents SET status = 'deleted', updated_at = now()
      WHERE tenant_id = $1 AND connector = $2 AND status <> 'deleted'`,
    [input.tenantId, input.connector],
  );
  return { documents: docs.rowCount ?? 0, chunks: chunks.rowCount ?? 0 };
}

export async function removeLocalRoot(tenantId: string, sourceId: string): Promise<number> {
  const source = await getSource(tenantId, sourceId);
  if (!source) return 0;
  stopWatcher(sourceId);
  const r = await queryAs(
    tenantId,
    `UPDATE file_sources SET status = 'disconnected' WHERE tenant_id = $1 AND id = $2`,
    [tenantId, sourceId],
  );
  return r.rowCount ?? 0;
}

/** Pause: stops watching and (via status) hides the source from ingest work. */
export async function pauseLocalRoot(tenantId: string, sourceId: string): Promise<FileSource | null> {
  await queryAs(
    tenantId,
    `UPDATE file_sources SET status = 'paused', last_error = NULL WHERE tenant_id = $1 AND id = $2`,
    [tenantId, sourceId],
  );
  stopWatcher(sourceId);
  return getSource(tenantId, sourceId);
}

/**
 * Resume (also used as "reconnect"): re-arms the watcher and rescans, because
 * files may have appeared while the source was paused.
 */
export async function resumeLocalRoot(tenantId: string, sourceId: string): Promise<{ source: FileSource | null; watching: boolean; rescan: 'started' | 'no_root' }> {
  const source = await getSource(tenantId, sourceId);
  if (!source || !source.root_path) return { source, watching: false, rescan: 'no_root' };
  await queryAs(
    tenantId,
    `UPDATE file_sources SET status = 'active', last_error = NULL WHERE tenant_id = $1 AND id = $2`,
    [tenantId, sourceId],
  );
  const w = startWatcher(tenantId, sourceId, source.root_path, source.connector, source.owner_id ?? null);
  void scanLocalRoot(tenantId, sourceId).catch(() => undefined);
  return { source: await getSource(tenantId, sourceId), watching: w.watching, rescan: 'started' };
}

/** Re-arm watchers after a restart, for every active local source. */
export async function rearmWatchers(): Promise<number> {
  const r = await query<FileSource>(
    `SELECT id::text, tenant_id::text, owner_id::text, kind, label, root_path, connector, status,
            file_count, last_scan_at, last_error
       FROM file_sources WHERE kind = 'local' AND status = 'active' AND root_path IS NOT NULL`,
  ).catch(() => ({ rows: [] as FileSource[] }));
  let n = 0;
  for (const s of r.rows) {
    if (!s.root_path) continue;
    const res = startWatcher(s.tenant_id, s.id, s.root_path, s.connector, s.owner_id);
    if (res.watching) n++;
  }
  return n;
}
