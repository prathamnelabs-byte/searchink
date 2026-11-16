/**
 * Google Drive *content* - the difference between finding a file by its name and
 * finding it by something written inside it.
 *
 * Google-native formats (Docs/Sheets/Slides) have no bytes to download, so they
 * are exported as text/CSV. Everything else (PDF, DOCX, XLSX, CSV, TXT...) is
 * fetched as bytes and handed to the same extractor local files use, so a single
 * search spans both without special cases downstream.
 *
 * Read-only: every call here is a GET against the readonly scope.
 */
import { config } from '../config.js';
import { getAccessToken } from './oauth.js';

// must match driveSync.ts/driveSearch.ts: the account row is stored as 'gdrive'
const CONNECTOR = 'gdrive';
const MAX_BYTES = 15 * 1024 * 1024;     // skip anything bigger than this
const MAX_TEXT = 2 * 1024 * 1024;       // cap exported text

/** Google-native types cannot be downloaded; they must be exported. */
const EXPORT_AS: Record<string, string> = {
  'application/vnd.google-apps.document': 'text/plain',
  'application/vnd.google-apps.spreadsheet': 'text/csv',
  'application/vnd.google-apps.presentation': 'text/plain',
};

export interface DriveContent {
  /** raw bytes for binary formats - the ingest extractor handles them */
  content?: Buffer;
  /** already-extracted text for Google-native exports */
  text?: string;
  note?: string;
}

export async function fetchDriveContent(input: {
  tenantId: string;
  fileId: string;
  mimeType: string;
  name: string;
  sizeBytes?: number | null;
}): Promise<DriveContent> {
  const base = (config.GOOGLE_API_BASE || 'https://www.googleapis.com/drive/v3').replace(/\/$/, '');
  let token: string;
  try {
    token = (await getAccessToken(input.tenantId, CONNECTOR)).token;
  } catch (e) {
    console.warn(`[driveContent] no token for "${input.name}": ${String(e).slice(0, 120)}`);
    return { note: 'no drive token' };
  }
  console.log(`[driveContent] fetching ${input.mimeType} "${input.name}" via ${base}`);
  const auth = { authorization: `Bearer ${token}` };

  try {
    const exportAs = EXPORT_AS[input.mimeType];
    if (exportAs) {
      const res = await fetch(
        `${base}/files/${encodeURIComponent(input.fileId)}/export?mimeType=${encodeURIComponent(exportAs)}`,
        { headers: auth },
      );
      if (!res.ok) {
        // Silent failures here are invisible: the file just quietly indexes as
        // metadata-only. Say it in the log.
        console.warn(`[driveContent] export ${res.status} for "${input.name}" (${input.fileId})`);
        return { note: `export failed (${res.status})` };
      }
      const text = (await res.text()).slice(0, MAX_TEXT);
      if (!text.trim()) {
        console.warn(`[driveContent] export was empty for "${input.name}" (${input.fileId})`);
        return { note: 'exported text was empty' };
      }
      console.log(`[driveContent] exported ${text.length} chars from "${input.name}"`);
      return { text };
    }

    if ((input.sizeBytes ?? 0) > MAX_BYTES) return { note: 'file too large to index' };

    const res = await fetch(`${base}/files/${encodeURIComponent(input.fileId)}?alt=media`, { headers: auth });
    if (!res.ok) {
      console.warn(`[driveContent] download ${res.status} for "${input.name}" (${input.fileId})`);
      return { note: `download failed (${res.status})` };
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_BYTES) return { note: 'file too large to index' };
    console.log(`[driveContent] downloaded ${bytes.length} bytes from "${input.name}"`);
    return { content: bytes };
  } catch (e) {
    console.warn(`[driveContent] error for "${input.name}": ${String(e).slice(0, 160)}`);
    return { note: String(e).slice(0, 120) };
  }
}
