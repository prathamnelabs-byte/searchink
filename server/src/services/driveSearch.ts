/**
 * Live Google Drive search.
 *
 * Two ways Drive content could reach a result list:
 *   (a) sync the whole drive into documents/chunks, then search the index
 *   (b) ask Drive at query time
 *
 * This does (b) for the result list and (a) only for files the user explicitly
 * syncs, because (a) alone makes "real-time" a lie: a file shared a minute ago
 * is not in the index until the next sync. Query-time search means a file that
 * exists in Drive right now is findable right now.
 *
 * Endpoint base is configurable (GOOGLE_API_BASE) so the connector mechanics can
 * be exercised against a local stub - Google itself needs a real client
 * credential, which this environment does not have.
 */
import { config } from '../config.js';
import { getAccessToken, getAccount } from './oauth.js';

export interface DriveHit {
  document_id: string;
  title: string;
  source: string;
  path_segments: string[];
  snippet: string;
  modified_at: string | null;
  permission_level: string | null;
  score: number;
  coverage: number;
  /** Where to open it: Drive's own viewer. */
  access_url: string | null;
  mime_type?: string | null;
  size_bytes?: number | null;
}

export interface DriveStatus {
  configured: boolean;
  /** True only when Google will actually accept the stored token. */
  connected: boolean;
  /** The permission exists but has expired — one reconnect click fixes it. */
  needs_reconnect?: boolean;
  reason?: string | null;
  account: { email: string | null; external_account_id: string; status: string } | null;
  scopes: string[];
  needs: string[];
}

const CONNECTOR = 'gdrive';

/** Is a Drive OAuth client set up at all? */
export function driveConfigured(): boolean {
  return Boolean((config.GOOGLE_CLIENT_ID ?? config.OIDC_CLIENT_ID) && (config.GOOGLE_CLIENT_SECRET ?? config.OIDC_CLIENT_SECRET));
}

export async function driveStatus(tenantId: string): Promise<DriveStatus> {
  const configured = driveConfigured();
  const needs: string[] = [];
  if (!config.GOOGLE_CLIENT_ID && !config.OIDC_CLIENT_ID) needs.push('GOOGLE_CLIENT_ID');
  if (!config.GOOGLE_CLIENT_SECRET && !config.OIDC_CLIENT_SECRET) needs.push('GOOGLE_CLIENT_SECRET');
  if (!config.GOOGLE_REDIRECT_URI && !config.OIDC_REDIRECT_URI) needs.push('GOOGLE_REDIRECT_URI');

  let account: DriveStatus['account'] = null;
  try {
    const acc = await getAccount(tenantId, CONNECTOR);
    if (acc && acc.status !== 'revoked') {
      account = { email: acc.email ?? null, external_account_id: acc.external_account_id, status: acc.status };
    }
  } catch {
    account = null;
  }
  // A database row is not a working connection. The OAuth app is still in
  // Testing, where Google expires refresh tokens after 7 days, so the page used
  // to say "connected" while every sync and live Drive search failed. Verify the
  // token, and say plainly that a reconnect is what is needed.
  let connected = Boolean(account);
  let needsReconnect = false;
  let reason: string | null = null;
  if (account) {
    try {
      await getAccessToken(tenantId, CONNECTOR);
    } catch (err) {
      connected = false;
      needsReconnect = true;
      reason = 'Google permission has expired — reconnect to resume syncing';
      console.warn('[driveStatus] token unusable:', (err as Error)?.message ?? err);
    }
  }

  return {
    configured,
    connected,
    needs_reconnect: needsReconnect,
    reason,
    account,
    // GOOGLE_SCOPES is a space-separated list; returning it as one array element
    // made the UI show a single run-on string instead of the granted scopes.
    scopes: String(config.GOOGLE_SCOPES ?? '').split(/\s+/).filter(Boolean),
    needs,
  };
}

/** Escape a user query for Drive's `q` grammar: single quotes double up. */
function escapeDriveQuery(q: string): string {
  return q.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function scoreFor(rank: number): { score: number; coverage: number } {
  // Drive has no relevance number of its own; a documented, monotonically
  // decreasing stand-in keeps hits ordered and comparable with the index arm.
  return { score: Math.max(1, 12 - rank * 1.5), coverage: Math.max(0.2, 1 - rank * 0.12) };
}

/**
 * Query Drive for files matching the user's words.
 * Returns [] when Drive is not connected - never throws into the search path.
 */
export async function searchDriveLive(input: {
  tenantId: string;
  q: string;
  limit?: number;
}): Promise<{ hits: DriveHit[]; error?: string }> {
  const limit = Math.min(input.limit ?? 10, 25);
  let token: string | null = null;
  try {
    token = (await getAccessToken(input.tenantId, CONNECTOR)).token;
  } catch (err) {
    return { hits: [], error: (err as Error).message };
  }
  if (!token) return { hits: [] };

  const words = input.q.trim().split(/\s+/).filter(Boolean).slice(0, 4);
  if (!words.length) return { hits: [] };

  // name OR fullText for each word: "realtime" means anything Drive can match.
  const clauses = words
    .map((w) => `(name contains '${escapeDriveQuery(w)}' or fullText contains '${escapeDriveQuery(w)}')`)
    .join(' and ');
  const q = `trashed = false and (${clauses})`;

  const url = `${config.GOOGLE_API_BASE}/files?q=${encodeURIComponent(q)}` +
    '&pageSize=' + limit +
    '&fields=' + encodeURIComponent('files(id,name,mimeType,modifiedTime,webViewLink,size,owners(displayName,emailAddress),parents)') +
    '&orderBy=modifiedTime desc';

  try {
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return { hits: [], error: `drive ${res.status}: ${detail.slice(0, 200)}` };
    }
    const body = (await res.json()) as {
      files?: Array<{
        id: string; name: string; mimeType?: string; modifiedTime?: string;
        webViewLink?: string; size?: string; owners?: Array<{ displayName?: string; emailAddress?: string }>;
      }>;
    };
    const hits = (body.files ?? []).map((f, i) => {
      const owner = f.owners?.[0]?.displayName || f.owners?.[0]?.emailAddress || '';
      const kind = (f.mimeType ?? '').includes('folder') ? 'folder' : 'file';
      return {
        document_id: `drive:${f.id}`,
        title: f.name,
        source: 'google-drive',
        path_segments: ['Drive'],
        snippet: `${kind}${owner ? ' · owner ' + owner : ''}${f.mimeType ? ' · ' + f.mimeType.split('.').pop() : ''}`,
        modified_at: f.modifiedTime ?? null,
        permission_level: 'drive-acl',
        ...scoreFor(i),
        access_url: f.webViewLink ?? `https://drive.google.com/open?id=${f.id}`,
        mime_type: f.mimeType ?? null,
        size_bytes: f.size ? Number(f.size) : null,
      } as DriveHit;
    });
    return { hits };
  } catch (err) {
    return { hits: [], error: (err as Error).message };
  }
}

/** Open target for a Drive file id (used by /documents/:id/open). */
export async function driveLinkFor(tenantId: string, fileId: string): Promise<string | null> {
  let token: string | null = null;
  try {
    token = (await getAccessToken(tenantId, CONNECTOR)).token;
  } catch {
    return null;
  }
  if (!token) return null;
  try {
    const res = await fetch(
      `${config.GOOGLE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=id,name,webViewLink`,
      { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } },
    );
    if (!res.ok) return null;
    const body = (await res.json()) as { webViewLink?: string; id?: string };
    return body.webViewLink ?? (body.id ? `https://drive.google.com/open?id=${body.id}` : null);
  } catch {
    return null;
  }
}
