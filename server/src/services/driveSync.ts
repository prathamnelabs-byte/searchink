/**
 * Drive metadata sync - shared by the route and the periodic index pass.
 *
 * The live Drive arm answers searches in real time; this is what keeps the
 * *index* in step with Drive: new files appear, edited files get a new revision,
 * and files that vanished from Drive stop being returned (a Drive-side delete,
 * an unshare, or a move out of the account).
 */
import { config } from '../config.js';
import { queryAs } from '../db.js';
import { ingestDocument, markMissingExcept } from './ingest.js';
import { fetchDriveContent } from './driveContent.js';
import { getAccessToken } from './oauth.js';
import { driveConfigured } from './driveSearch.js';

const CONNECTOR = 'gdrive';
const INDEXED_CONNECTORS = ['gdrive', 'google-drive'];

export interface DriveSyncResult {
  synced: number; of: number; added: number; updated: number; removed: number;
}

type DriveFile = {
  id: string; name: string; mimeType?: string; modifiedTime?: string;
  webViewLink?: string; size?: string;
  owners?: Array<{ displayName?: string; emailAddress?: string }>;
};

export async function syncDriveFiles(input: { tenantId: string }): Promise<DriveSyncResult | null> {
  if (!driveConfigured()) return null;
  let token: string | null = null;
  try {
    token = (await getAccessToken(input.tenantId, CONNECTOR)).token;
  } catch (err) {
    // Silent returns here cost hours: "connected" in the UI while the sync
    // quietly refuses is indistinguishable from a working integration.
    console.warn('[driveSync] token unavailable:', (err as Error)?.message ?? err);
    return null;
  }
  if (!token) return null;

  const url = `${config.GOOGLE_API_BASE}/files?pageSize=100&orderBy=modifiedTime desc&fields=` +
    encodeURIComponent('files(id,name,mimeType,modifiedTime,webViewLink,size,owners(displayName,emailAddress))') +
    '&q=' + encodeURIComponent('trashed = false');
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
  if (!res.ok) throw new Error(`drive ${res.status}`);
  const files = ((await res.json()) as { files?: DriveFile[] }).files ?? [];

  const before = await queryAs<{ external_id: string; revision: string | null; title: string }>(
    input.tenantId,
    `SELECT external_id, revision, title FROM documents
      WHERE tenant_id = $1 AND connector = ANY($2::text[]) AND status = 'indexed'`,
    [input.tenantId, INDEXED_CONNECTORS],
  ).catch(() => ({ rows: [] as { external_id: string; revision: string | null; title: string }[] }));
  const beforeById = new Map(before.rows.map((x) => [x.external_id, x]));
  const liveIds = new Set(files.map((f) => f.id));

  let synced = 0, added = 0, updated = 0;
  for (const f of files) {
    const owner = f.owners?.[0]?.displayName || f.owners?.[0]?.emailAddress || '';
    const meta = `Drive file: ${f.name}${owner ? `\nOwner: ${owner}` : ''}${f.mimeType ? `\nType: ${f.mimeType}` : ''}${f.webViewLink ? `\nLink: ${f.webViewLink}` : ''}`;
    // The file's actual contents, not just its name. Google-native formats come
    // back as exported text; binaries as bytes the local extractor understands.
    const fetched = await fetchDriveContent({
      tenantId: input.tenantId, fileId: f.id, mimeType: f.mimeType ?? '',
      name: f.name, sizeBytes: f.size ? Number(f.size) : null,
    }).catch(() => ({}) as { content?: Buffer; text?: string });
    try {
      await ingestDocument(input.tenantId, CONNECTOR, {
        externalId: f.id,
        revision: f.modifiedTime ?? new Date().toISOString(),
        title: f.name,
        mimeType: f.mimeType ?? 'application/octet-stream',
        path: `Drive/${f.name}`,
        // the hash that decides skip-vs-reindex must cover the fetched text too,
        // otherwise a document that changed inside Drive would be passed over
        content: fetched.content ?? Buffer.from(`${f.name}\n${owner}\n${f.mimeType ?? ''}\n${f.webViewLink ?? ''}\n${fetched.text ?? ''}`, 'utf8'),
        // Metadata goes LAST: the search snippet is taken from the start of the
        // text, and the caller wants to see the sentence that matched.
        text: fetched.content ? undefined : (fetched.text ? `${fetched.text}\n\n---\n${meta}` : meta),
        sourceUpdatedAt: f.modifiedTime ? new Date(f.modifiedTime) : new Date(),
        principals: [`tenant:${input.tenantId}`],
      });
      synced++;
      const prev = beforeById.get(f.id);
      if (!prev) added++;
      else if (prev.revision !== (f.modifiedTime ?? null)) updated++;
    } catch {
      // one unreadable file must not abort the sync
    }
  }

  const removed = await markMissingExcept({
    tenantId: input.tenantId, connectors: INDEXED_CONNECTORS, keepExternalIds: [...liveIds],
  }).catch(() => 0);

  await queryAs(
    input.tenantId,
    `UPDATE file_sources SET file_count = $2, last_scan_at = now(), status = 'active'
      WHERE tenant_id = $1 AND connector = $3`,
    [input.tenantId, synced, CONNECTOR],
  ).catch(() => undefined);

  return { synced, of: files.length, added, updated, removed };
}
