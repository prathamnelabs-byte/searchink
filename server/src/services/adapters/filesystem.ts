/**
 * Filesystem connector (task 0.11).
 *
 * The first adapter, deliberately the simplest one: it reads a folder. Writing
 * it first fixes the exact shape every later adapter must follow, and it is the
 * only adapter Phase 0 needs.
 *
 * Done when: a unit test returns exactly the expected files for a fixture folder.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ChangeSet, ConnectorAdapter, SourceDocument } from './types.js';

/** Extensions Phase 0 can read as text. Full extraction is Phase 3, task 3.2. */
/** Everything the ingest pipeline can actually extract text from. */
const SUPPORTED_EXTENSIONS: Record<string, true> = {
  '.md': true, '.markdown': true, '.txt': true, '.csv': true, '.tsv': true, '.json': true,
  '.yaml': true, '.yml': true, '.html': true, '.htm': true, '.xml': true, '.log': true,
  '.pdf': true, '.docx': true, '.xlsx': true, '.doc': true, '.rtf': true,
};

/**
 * Media types. These are indexed for their metadata and their visual content,
 * never by reading the file into memory: a 2 GB video must not be buffered just
 * to learn its duration.
 */
const MEDIA_EXTENSIONS: Record<string, 'image' | 'video'> = {
  '.jpg': 'image', '.jpeg': 'image', '.png': 'image', '.webp': 'image', '.gif': 'image',
  '.bmp': 'image', '.tif': 'image', '.tiff': 'image', '.heic': 'image', '.avif': 'image',
  '.mp4': 'video', '.mov': 'video', '.mkv': 'video', '.avi': 'video', '.webm': 'video',
  '.m4v': 'video', '.wmv': 'video', '.flv': 'video', '.mpg': 'video', '.mpeg': 'video',
};

const TEXT_EXTENSIONS: Record<string, string> = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.html': 'text/html', '.htm': 'text/html',
  '.xml': 'application/xml',
  '.yaml': 'text/plain', '.yml': 'text/plain', '.toml': 'text/plain', '.ini': 'text/plain',
  '.log': 'text/plain', '.cfg': 'text/plain', '.conf': 'text/plain', '.env': 'text/plain',
  '.sql': 'text/plain', '.r': 'text/plain',
  // code files: indexed as plain text so their content is searchable
  '.ts': 'text/plain', '.js': 'text/plain', '.jsx': 'text/plain', '.tsx': 'text/plain',
  '.py': 'text/plain', '.sh': 'text/plain', '.bat': 'text/plain', '.ps1': 'text/plain',
  '.css': 'text/plain', '.scss': 'text/plain', '.less': 'text/plain',
  '.java': 'text/plain', '.c': 'text/plain', '.cpp': 'text/plain', '.h': 'text/plain',
  '.hpp': 'text/plain', '.go': 'text/plain', '.rb': 'text/plain', '.php': 'text/plain',
  '.swift': 'text/plain', '.kt': 'text/plain', '.rs': 'text/plain', '.vue': 'text/plain',
  '.svelte': 'text/plain', '.astro': 'text/plain',
};

/**
 * Files that are never documents: Windows shortcuts, system files, lock files,
 * thumbnails. They are skipped at walk time so they never reach the indexer
 * (and never appear as a "failed" document the user has to explain).
 */
const SKIP_FILES = new Set([
  'desktop.ini', 'thumbs.db', '.ds_store', '.directory',
  'license', 'license.txt', 'license.md',
]);
const SKIP_EXTS = new Set(['.lnk', '.url', '.desktop', '.tmp', '~', '.swp', '.bak']);

const MIME_BY_EXT: Record<string, string> = {
  ...TEXT_EXTENSIONS,
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  // media
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.heic': 'image/heic', '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska', '.avi': 'video/x-msvideo',
  '.webm': 'video/webm', '.m4v': 'video/x-m4v', '.wmv': 'video/x-ms-wmv', '.flv': 'video/x-flv',
  '.mpg': 'video/mpeg', '.mpeg': 'video/mpeg',
};

export interface FilesystemAdapterOptions {
  root: string;
  /** Written to documents.connector. Defaults to 'filesystem'. */
  name?: string;
  /**
   * File at the root holding the path -> principals mapping (task 2.2).
   * Defaults to '_access.json'. Absent file means every document is
   * restricted, which is the fail-closed default rather than a mistake.
   */
  accessManifest?: string;
  /**
   * Readers to apply when there is NO manifest at the root.
   *
   * Deliberately opt-in. The fail-closed default stays exactly as it was for
   * every source that does not set this, because "no rule matched" must keep
   * meaning "restricted". It exists for removable devices: writing an
   * _access.json onto a device the user owns would mean modifying their media
   * just to index it, so the grant is supplied in memory instead.
   */
  defaultPrincipals?: string[];
}

/** The shape of _access.json. */
interface AccessManifest {
  /** Applied to any path with no explicit rule. Absent means restricted. */
  default?: string[];
  /** Longest matching path prefix wins. */
  paths?: Record<string, string[]>;
}

export class FilesystemAdapter implements ConnectorAdapter {
  readonly name: string;
  private readonly root: string;
  private readonly manifestName: string;
  private readonly defaultPrincipals: string[];
  /** Loaded once per adapter instance; the manifest is small and static. */
  private manifest: AccessManifest | null | undefined;

  constructor(opts: FilesystemAdapterOptions) {
    this.root = path.resolve(opts.root);
    this.name = opts.name ?? 'filesystem';
    this.manifestName = opts.accessManifest ?? '_access.json';
    this.defaultPrincipals = opts.defaultPrincipals ?? [];
  }

  /** Read _access.json, or null when there is none. */
  private async loadManifest(): Promise<AccessManifest | null> {
    if (this.manifest !== undefined) return this.manifest;
    try {
      const raw = await fs.readFile(path.join(this.root, this.manifestName), 'utf8');
      this.manifest = JSON.parse(raw) as AccessManifest;
    } catch {
      // No manifest, or an unparseable one: treat as "nothing is mapped".
      this.manifest = null;
    }
    return this.manifest;
  }

  /**
   * Resolve a document's readers (task 2.2).
   *
   * FAIL CLOSED. A path that matches no rule and has no default returns an
   * empty list - the document is written restricted rather than assumed
   * tenant-wide. Guessing wrong here leaks a private file; refusing leaks
   * nothing. The reason is returned so ingest can log what could not be mapped.
   */
  private async principalsFor(
    externalId: string,
  ): Promise<{ principals: string[]; unmappedReason?: string }> {
    const manifest = await this.loadManifest();
    if (!manifest) {
      if (this.defaultPrincipals.length) {
        return {
          principals: this.defaultPrincipals,
          unmappedReason: `no ${this.manifestName}; used the connector default`,
        };
      }
      return {
        principals: [],
        unmappedReason: `no ${this.manifestName} at the connector root`,
      };
    }

    // Longest matching prefix wins, so a specific file rule beats its folder.
    let best: { prefix: string; principals: string[] } | null = null;
    for (const [prefix, principals] of Object.entries(manifest.paths ?? {})) {
      if (externalId.startsWith(prefix) && (!best || prefix.length > best.prefix.length)) {
        best = { prefix, principals };
      }
    }
    if (best) return { principals: best.principals };

    if (manifest.default?.length) return { principals: manifest.default };

    return {
      principals: [],
      unmappedReason: `no rule matches '${externalId}' and no default is set`,
    };
  }

  /** Recursively list files, skipping dotfiles and dot-directories. */
  /**
   * Directories that are never content: dependency trees, build output, caches.
   * The project itself often lives inside a connected folder (Downloads), and
   * walking node_modules there means tens of thousands of files - the scan never
   * finished and the folder reported 0 files.
   */
  private static readonly SKIP_DIRS = new Set([
    'node_modules', '.git', '.data', 'graphify-out', 'pgdata',
    'dist', 'build', 'out', 'target', 'venv', '.venv', '__pycache__',
    'AppData', '$RECYCLE.BIN', 'System Volume Information', 'Windows',
    '.next', '.nuxt', '.cache', '.gradle', '.idea', '.vs',
  ]);

  private async walk(dir: string, out: string[] = []): Promise<string[]> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      // ENOENT: no folder yet. Protected/locked folders (EPERM, EACCES, EBUSY,
      // ENOTFOUND) are skipped rather than fatal - one unreadable directory used
      // to abort the entire scan, which is why a whole folder reported 0 files.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || code === 'ENOTFOUND') return out;
      throw err;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      // The access manifest is metadata, not a document.
      if (entry.name === this.manifestName) continue;
      if (entry.isDirectory() && FilesystemAdapter.SKIP_DIRS.has(entry.name)) continue;
      if (!entry.isDirectory()) {
        const lower = entry.name.toLowerCase();
        if (SKIP_FILES.has(lower)) continue;
        if (SKIP_EXTS.has(path.extname(lower))) continue;
        if (lower.startsWith('~$')) continue;       // Office lock file
      }
      // Office writes '~$name.docx' lock files next to open documents; they are
      // a few bytes of junk and every extractor rejects them. Skipping them here
      // is why the scan no longer reports hundreds of "failed to index".
      if (entry.name.startsWith('~$') || entry.name.endsWith('.tmp')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await this.walk(full, out);
      else if (entry.isFile()) out.push(full);
    }
    return out;
  }

  /** externalId is the path relative to the root, POSIX-separated. */
  private toExternalId(absPath: string): string {
    return path.relative(this.root, absPath).split(path.sep).join('/');
  }

  private async readOne(absPath: string): Promise<SourceDocument> {
    const stat = await fs.stat(absPath);
    const ext = path.extname(absPath).toLowerCase();

    // Media: build a metadata payload instead of reading the file. The bytes are
    // only ever touched by ffmpeg/ffprobe, from the path, in services/media.ts.
    const mediaKind = MEDIA_EXTENSIONS[ext];
    if (mediaKind) {
      const externalId = this.toExternalId(absPath);
      const access = await this.principalsFor(externalId);
      const when = stat.mtime.toISOString().slice(0, 10);
      const summary = [
        path.basename(absPath),
        `${mediaKind === 'video' ? 'Video' : 'Image'} file`,
        path.dirname(externalId) && path.dirname(externalId) !== '.' ? `in folder ${path.dirname(externalId)}` : '',
        `${(stat.size / 1024).toFixed(0)} KB`,
        `modified ${when}`,
      ].filter(Boolean).join(' · ');
      return {
        principals: access.principals,
        unmappedReason: access.unmappedReason,
        externalId,
        revision: `media:${stat.size}:${Math.round(stat.mtimeMs)}`,
        title: path.basename(absPath),
        mimeType: MIME_BY_EXT[ext] ?? (mediaKind === 'video' ? 'video/mp4' : 'image/jpeg'),
        path: externalId,
        content: Buffer.from(summary, 'utf8'),
        text: summary,
        sourceUpdatedAt: stat.mtime,
      };
    }

    const content = await fs.readFile(absPath);
    const mimeType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
    const isText = ext in TEXT_EXTENSIONS;

    const externalId = this.toExternalId(absPath);
    const access = await this.principalsFor(externalId);

    return {
      principals: access.principals,
      unmappedReason: access.unmappedReason,
      externalId,
      // Content hash rather than mtime: mtime changes on a copy, a hash does not.
      revision: crypto.createHash('sha256').update(content).digest('hex'),
      title: path.basename(absPath, ext),
      mimeType,
      path: this.toExternalId(absPath),
      content,
      sourceUpdatedAt: stat.mtime,
      text: isText ? content.toString('utf8') : undefined,
    };
  }

  async listChanges(cursor: string | null): Promise<ChangeSet> {
    const files = await this.walk(this.root);
    const added: SourceDocument[] = [];
    const updated: SourceDocument[] = [];

    // Phase 0 re-reads everything and reports it all as "added"; the ingest
    // worker deduplicates by content hash, so a re-run costs no work. Phase 4
    // replaces this with a real delta cursor.
    for (const f of files) {
      // Skip types no extractor can read before opening them: otherwise a folder
      // of installers, videos and archives is read in full for nothing.
      const ext = path.extname(f).toLowerCase();
      if (!(ext in SUPPORTED_EXTENSIONS) && !(ext in MEDIA_EXTENSIONS)) continue;
      // A locked Office temp file, a deleted-since-the-walk file, or a path that
      // vanished mid-scan must not take the whole scan down with it.
      try {
        added.push(await this.readOne(f));
      } catch {
        continue;
      }
    }

    const newest = added.reduce(
      (acc, d) => (d.sourceUpdatedAt > acc ? d.sourceUpdatedAt : acc),
      new Date(0),
    );

    return {
      added,
      updated,
      deletedExternalIds: [],
      cursor: cursor ?? newest.toISOString(),
    };
  }

  async fetch(externalId: string): Promise<SourceDocument | null> {
    const abs = path.join(this.root, ...externalId.split('/'));
    // Refuse to escape the root: an externalId of '../../etc/passwd' must not read.
    if (!path.resolve(abs).startsWith(this.root + path.sep) && path.resolve(abs) !== this.root) {
      return null;
    }
    try {
      return await this.readOne(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }
}
