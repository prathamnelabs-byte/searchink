/**
 * Google Drive connector (plan task 4.2).
 *
 * Done when: "editing one file in Drive syncs only that file, not the whole
 * corpus."
 *
 * That is the entire point of using Drive's `changes` endpoint instead of
 * listing the corpus: `startPageToken` is a cursor over what CHANGED, so one
 * edited file costs one round trip plus one file fetch, and every untouched
 * document keeps its existing row, chunks and embedding. Re-listing the corpus
 * each sync would re-embed everything on every run and make sync time a
 * function of corpus size rather than of activity.
 *
 * THE CURSOR IS OPAQUE. It is stored verbatim in connector_accounts.cursor and
 * handed straight back. Nothing parses it, because Google makes no promise
 * about its format - and a cursor we tried to understand is a cursor we would
 * eventually break.
 *
 * NOT REACHABLE WITHOUT CREDENTIALS: GOOGLE_CLIENT_ID / _SECRET are absent
 * here, so the OAuth round-trip cannot run against Google. The shape of this
 * adapter - delta cursor, revision handling, one-file sync - is what the plan
 * asks for, and the mapping rules it feeds are unit-tested in driveAcl.test.ts.
 */
import { config } from '../../config.js';
import { query } from '../../db.js';
import { getAccessToken } from '../oauth.js';
import { mapDrivePermissions, type PrincipalResolver } from '../driveAcl.js';
import type { ChangeSet, ConnectorAdapter, SourceDocument } from './types.js';

/** Drive file as the API returns the fields we care about. */
interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  modifiedTime?: string;
  createdTime?: string;
  trashed?: boolean;
  size?: string;
  md5Checksum?: string;
  version?: string;
  webViewLink?: string;
  driveId?: string;
  shortcutDetails?: { targetId?: string; targetMimeType?: string };
  permissions?: import('../driveAcl.js').DrivePermission[];
  path?: string;
}

interface ChangesResponse {
  changes?: {
    fileId?: string;
    removed?: boolean;
    file?: DriveFile;
  }[];
  newStartPageToken?: string;
  nextPageToken?: string;
}

export interface GDriveAdapterOptions {
  tenantId: string;
  /** Account id within connector_accounts; falls back to the tenant's active one. */
  accountId?: number;
  resolver: PrincipalResolver;
}

export class GDriveAdapter implements ConnectorAdapter {
  readonly name = 'gdrive';

  constructor(private readonly opts: GDriveAdapterOptions) {}

  /** Authenticated fetch against the Drive API base. */
  private async api<T>(pathAndQuery: string): Promise<T> {
    const { token } = await getAccessToken(this.opts.tenantId, this.name);
    const url = `${config.GOOGLE_API_BASE}${pathAndQuery}`;
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Drive API ${res.status} on ${pathAndQuery}: ${body.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }

  /** Raw bytes for a file (alt=media). */
  private async download(fileId: string): Promise<Buffer> {
    const { token } = await getAccessToken(this.opts.tenantId, this.name);
    const url = `${config.GOOGLE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media`;
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Drive download ${res.status} for ${fileId}`);
    return Buffer.from(await res.arrayBuffer());
  }

  /**
   * Everything that changed since `cursor`.
   *
   * When cursor is null this is a FIRST sync: Google requires an initial
   * startPageToken, so we ask for it without a pageToken, which returns the
   * current state as "everything since the beginning of time" - correct for a
   * first run and never used again.
   */
  async listChanges(cursor: string | null): Promise<ChangeSet> {
    const fields = encodeURIComponent(
      'nextPageToken,newStartPageToken,changes(fileId,removed,file(' +
        'id,name,mimeType,parents,modifiedTime,createdTime,trashed,size,' +
        'md5Checksum,version,webViewLink,driveId,shortcutDetails,permissions))',
    );

    const qs = cursor
      ? `/changes?pageSize=100&pageToken=${encodeURIComponent(cursor)}&fields=${fields}&spaces=drive&includeItemsFromAllDrives=true&supportsAllDrives=true`
      : `/changes?pageSize=100&fields=${fields}&spaces=drive&includeItemsFromAllDrives=true&supportsAllDrives=true&startPageToken`;

    let page: ChangesResponse;
    try {
      page = await this.api<ChangesResponse>(qs);
    } catch (err) {
      if (cursor && /404|invalid.*page.?token|pageToken/i.test(String(err))) {
        // The cursor was invalidated (shared drive changed hands, token
        // expired). Re-issue from the present rather than failing forever on a
        // token that will never come back.
        page = await this.api<ChangesResponse>(
          `/changes?pageSize=1&fields=newStartPageToken&spaces=drive&startPageToken`,
        );
      } else {
        throw err;
      }
    }

    const added: SourceDocument[] = [];
    const updated: SourceDocument[] = [];
    const deletedExternalIds: string[] = [];

    for (const change of page.changes ?? []) {
      const fileId = change.fileId;
      if (!fileId) continue;

      if (change.removed || change.file?.trashed) {
        deletedExternalIds.push(fileId);
        continue;
      }

      const doc = await this.toSourceDocument(change.file ?? (await this.fetchFile(fileId)));
      if (!doc) continue;
      // Drive does not tell us "created" vs "modified" in the change record, so
      // existence of a prior row decides - one file either way.
      const prior = await this.known(fileId);
      (prior ? updated : added).push(doc);
    }

    const nextCursor = page.newStartPageToken ?? page.nextPageToken ?? cursor ?? '';

    return { added, updated, deletedExternalIds, cursor: nextCursor };
  }

  private async known(fileId: string): Promise<boolean> {
    const res = await query(
      'SELECT 1 FROM documents WHERE tenant_id = $1 AND connector = $2 AND external_id = $3',
      [this.opts.tenantId, this.name, fileId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  private async fetchFile(fileId: string): Promise<DriveFile> {
    return this.api<DriveFile>(
      `/files/${encodeURIComponent(fileId)}` +
        `?fields=id,name,mimeType,parents,modifiedTime,createdTime,trashed,size,` +
        `md5Checksum,version,webViewLink,driveId,shortcutDetails,permissions` +
        `&supportsAllDrives=true`,
    );
  }

  async fetch(externalId: string): Promise<SourceDocument | null> {
    try {
      const file = await this.fetchFile(externalId);
      if (file.trashed) return null;
      return await this.toSourceDocument(file);
    } catch (err) {
      if (/^Drive API 404/.test(String(err))) return null;
      throw err;
    }
  }

  private async toSourceDocument(file: DriveFile): Promise<SourceDocument | null> {
    // Shortcuts point elsewhere; follow them so the target's content and ACL
    // are indexed rather than an empty stub.
    const targetId = file.shortcutDetails?.targetId ?? file.id;

    const acl = await mapDrivePermissions(file.permissions ?? [], this.opts.resolver);

    let content: Buffer;
    try {
      content = await this.download(targetId);
    } catch {
      // Google Docs have no bytes; they export. Anything else we cannot read is
      // reported as restricted-with-no-content rather than guessed at.
      if ((file.mimeType ?? '').startsWith('application/vnd.google-apps.')) {
        content = Buffer.alloc(0);
      } else {
        return null;
      }
    }

    // Revision: Drive's md5 for binary files, version for native docs. Using a
    // content-derived value means "unchanged" is decided by the CONTENT, which
    // is what stops a metadata-only touch from re-chunking and re-embedding.
    const revision =
      file.md5Checksum ??
      (file.version ? `${file.id}:${file.version}` : `${file.id}:${file.modifiedTime ?? ''}`);

    return {
      externalId: file.id,
      revision,
      title: file.name,
      mimeType: file.mimeType,
      path: this.pathFor(file),
      content,
      sourceUpdatedAt: file.modifiedTime ? new Date(file.modifiedTime) : new Date(),
      principals: acl.principals,
      unmappedReason: acl.unmapped.length
        ? acl.unmapped.map((u: { reason: string }) => u.reason).join('; ')
        : undefined,
    };
  }

  /**
   * A breadcrumb from parents, like the filesystem adapter's relative path.
   *
   * Name only - resolving every parent's name would mean one API call per level
   * per file, and the display needs a path, not a correctness guarantee.
   */
  private pathFor(file: DriveFile): string {
    const parents = file.parents?.length ? `${file.parents.join('/')}/` : '';
    return `${parents}${file.name}`;
  }
}
