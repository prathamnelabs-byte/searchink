/**
 * Media (images + videos): metadata, thumbnails and CLIP fingerprints.
 *
 * WHY THIS EXISTS SEPARATELY FROM THE TEXT PIPELINE
 * A photograph has no text to extract. Metadata (name, folder, type, size, date
 * taken, camera, duration) gets the file *findable*; CLIP vectors get it findable
 * by what it looks like. The two are complementary: "IMG_2043" is a name match,
 * "whiteboard" is a visual match, and a search should answer both.
 *
 * Everything here is LOCAL: ffprobe/ffmpeg for metadata and frames, and a CLIP
 * model through the same transformers.js runtime the text embeddings already use.
 * No image ever leaves the machine, and no API key is involved.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { queryAs } from '../db.js';
import { objectStore } from './objectStore.js';

export type MediaKind = 'image' | 'video';

/** Extensions that go through this pipeline. Kept next to the adapter's list. */
export const MEDIA_EXTENSIONS: Record<string, MediaKind> = {
  '.jpg': 'image', '.jpeg': 'image', '.png': 'image', '.webp': 'image', '.gif': 'image',
  '.bmp': 'image', '.tif': 'image', '.tiff': 'image', '.heic': 'image', '.avif': 'image',
  '.mp4': 'video', '.mov': 'video', '.mkv': 'video', '.avi': 'video', '.webm': 'video',
  '.m4v': 'video', '.wmv': 'video', '.flv': 'video', '.mpg': 'video', '.mpeg': 'video',
};

export interface MediaProbe {
  kind: MediaKind;
  width: number | null;
  height: number | null;
  durationS: number | null;
  codec: string | null;
  fps: number | null;
  fileBytes: number | null;
  takenAt: string | null;
  camera: string | null;
  gps: string | null;
  error?: string;
}

function runCapture(cmd: string, args: string[], timeoutMs = 60_000): Promise<{ code: number; out: Buffer; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true, shell: false });
    const chunks: Buffer[] = [];
    let err = '';
    const t = setTimeout(() => { try { child.kill(); } catch { /* gone */ } }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => chunks.push(d));
    child.stderr.on('data', (d: Buffer) => { err += String(d); });
    child.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out: Buffer.concat(chunks), err: String(e) }); });
    child.on('close', (code) => { clearTimeout(t); resolve({ code: code ?? -1, out: Buffer.concat(chunks), err }); });
  });
}

/**
 * Locate ffmpeg/ffprobe without assuming they were installed.
 *
 * They come from PATH today, which is fine on the machine that has them and
 * fails everywhere else — media indexing (thumbnails, EXIF, video keyframes)
 * silently produces nothing on a fresh laptop. Resolution order is:
 *
 *   1. the configured value, if it points at a file that exists
 *   2. a bundled copy next to the app (vendor/ffmpeg) — how a portable install ships
 *   3. the configured bare name, which let the OS search PATH
 *
 * Callers check hasMediaTools() so a missing binary degrades to "media metadata
 * unavailable" instead of failing an index pass.
 */
function resolveTool(configured: string, exe: string): string {
  if (configured && configured !== exe && existsSync(configured)) return configured;
  const bundled = path.resolve(APP_ROOT, 'vendor', 'ffmpeg', exe + '.exe');
  if (existsSync(bundled)) return bundled;
  const bundledNoExt = path.resolve(APP_ROOT, 'vendor', 'ffmpeg', exe);
  if (existsSync(bundledNoExt)) return bundledNoExt;
  return configured;
}

const APP_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..');
const FFPROBE = resolveTool(config.FFPROBE_BIN, 'ffprobe');
const FFMPEG = resolveTool(config.FFMPEG_BIN, 'ffmpeg');

const ffprobe = () => FFPROBE;
const ffmpeg = () => FFMPEG;

/** True when the binaries resolve to something real, so callers can skip cleanly. */
export function hasMediaTools(): boolean {
  const real = (p: string) => p.includes(path.sep) || p.includes('/') ? existsSync(p) : true;
  return real(FFPROBE) && real(FFMPEG);
}

/**
 * Technical metadata. ffprobe reads both stills and videos, so one call covers
 * dimensions/duration/codec; EXIF is layered on for JPEGs where it exists.
 */
export async function probeMedia(absPath: string, kind: MediaKind): Promise<MediaProbe> {
  const probe: MediaProbe = {
    kind, width: null, height: null, durationS: null, codec: null, fps: null,
    fileBytes: null, takenAt: null, camera: null, gps: null,
  };
  probe.fileBytes = await stat(absPath).then((s) => s.size).catch(() => null);

  const args = ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', absPath];
  const r = await runCapture(ffprobe(), args);
  if (r.code === 0) {
    try {
      const j = JSON.parse(r.out.toString('utf8')) as {
        streams?: Array<{ codec_type?: string; width?: number; height?: number; codec_name?: string; avg_frame_rate?: string; duration?: string }>;
        format?: { duration?: string; tags?: Record<string, string> };
      };
      const v = (j.streams ?? []).find((s) => s.codec_type === 'video') ?? j.streams?.[0];
      if (v) {
        probe.width = v.width ?? null;
        probe.height = v.height ?? null;
        probe.codec = v.codec_name ?? null;
        const fr = (v.avg_frame_rate ?? '').split('/').map(Number);
        if (fr.length === 2 && fr[0] && fr[1]) probe.fps = Number((fr[0] / fr[1]).toFixed(2));
      }
      const dur = j.format?.duration ?? v?.duration;
      if (dur && Number(dur) > 0) probe.durationS = Number(Number(dur).toFixed(2));
      const tags = j.format?.tags ?? {};
      const created = tags['creation_time'] ?? tags['date'] ?? null;
      if (created && !Number.isNaN(Date.parse(created))) probe.takenAt = new Date(created).toISOString();
    } catch { /* unparseable probe output is not fatal */ }
  } else {
    probe.error = r.err.slice(0, 200) || 'ffprobe failed';
  }

  // ffprobe reports an intrinsic frame duration (~0.04s) for stills; a picture
  // has no duration and showing one is simply wrong.
  if (kind === 'image') probe.durationS = null;

  if (kind === 'image' && /\.(jpe?g|tiff?|heic|avif)$/i.test(absPath)) {
    const exif = await readExif(absPath).catch(() => null);
    if (exif) {
      if (exif.takenAt) probe.takenAt = exif.takenAt;
      if (exif.camera) probe.camera = exif.camera;
      if (exif.gps) probe.gps = exif.gps;
      if (!probe.width && exif.width) probe.width = exif.width;
      if (!probe.height && exif.height) probe.height = exif.height;
    }
  }
  return probe;
}

/**
 * Minimal EXIF reader: DateTimeOriginal, Make/Model and GPS from the APP1
 * segment. Deliberately small - it is metadata sugar, so anything it cannot parse
 * is simply absent rather than an indexing failure.
 */
export async function readExif(absPath: string): Promise<{ takenAt?: string; camera?: string; gps?: string; width?: number; height?: number } | null> {
  const buf = await readFile(absPath);
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;   // not a JPEG

  let off = 2;
  let tiff = -1;
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) break;
    const marker = buf[off + 1]!;
    const size = buf.readUInt16BE(off + 2);
    if (marker === 0xe1 && buf.toString('ascii', off + 4, off + 10) === 'Exif\0\0') { tiff = off + 10; break; }
    off += 2 + size;
  }
  if (tiff < 0 || tiff + 8 > buf.length) return null;

  const le = buf.toString('ascii', tiff, tiff + 2) === 'II';
  const u16 = (o: number) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o: number) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  if (u16(tiff + 2) !== 0x2a) return null;

  const out: { takenAt?: string; camera?: string; gps?: string; width?: number; height?: number } = {};
  const readIfd = (base: number, entries: number): Map<number, { type: number; count: number; valueOff: number }> => {
    const m = new Map<number, { type: number; count: number; valueOff: number }>();
    for (let i = 0; i < entries; i++) {
      const e = base + 2 + i * 12;
      if (e + 12 > buf.length) break;
      m.set(u16(e), { type: u16(e + 2), count: u32(e + 4), valueOff: e + 8 });
    }
    return m;
  };
  const ascii = (valOff: number, count: number) => {
    const at = count > 4 ? tiff + u32(valOff) : valOff;
    return buf.toString('ascii', at, at + Math.max(1, count - 1)).replace(/\0+$/, '').trim();
  };

  const ifd0Count = u16(tiff + 8);
  const ifd0 = readIfd(tiff + 8, ifd0Count);
  const make = ifd0.get(0x010f) ? ascii(ifd0.get(0x010f)!.valueOff, ifd0.get(0x010f)!.count) : '';
  const model = ifd0.get(0x0110) ? ascii(ifd0.get(0x0110)!.valueOff, ifd0.get(0x0110)!.count) : '';
  if (make || model) out.camera = [make, model].filter(Boolean).join(' ').slice(0, 80);
  if (ifd0.get(0x0100)) out.width = u32(ifd0.get(0x0100)!.valueOff);
  if (ifd0.get(0x0101)) out.height = u32(ifd0.get(0x0101)!.valueOff);

  // EXIF sub-IFD: DateTimeOriginal
  const exifPtr = ifd0.get(0x8769);
  if (exifPtr) {
    const sub = readIfd(tiff + u32(exifPtr.valueOff), u16(tiff + u32(exifPtr.valueOff)));
    const dto = sub.get(0x9003) ?? sub.get(0x9004) ?? sub.get(0x0132);
    if (dto) {
      const raw = ascii(dto.valueOff, dto.count);            // "2026:08:14 17:03:22"
      const m = raw.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}:\d{2}:\d{2})/);
      if (m) out.takenAt = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}`).toISOString();
    }
  }

  // GPS sub-IFD: latitude/longitude as deg/min/sec rationals
  const gpsPtr = ifd0.get(0x8825);
  if (gpsPtr) {
    const g = readIfd(tiff + u32(gpsPtr.valueOff), u16(tiff + u32(gpsPtr.valueOff)));
    const rat = (entry?: { valueOff: number; count: number }) => {
      if (!entry) return null;
      const at = tiff + u32(entry.valueOff);
      if (at + 8 > buf.length) return null;
      const num = u32(at), den = u32(at + 4);
      return den ? num / den : null;
    };
    const dms = (base: number, ref: number) => {
      const d = rat(g.get(base + 1)), m = rat(g.get(base + 2)), s = rat(g.get(base + 3));
      if (d == null) return null;
      const refEntry = g.get(ref);
      const sign = refEntry ? (ascii(refEntry.valueOff, refEntry.count) === 'S' || ascii(refEntry.valueOff, refEntry.count) === 'W' ? -1 : 1) : 1;
      return sign * (d + (m ?? 0) / 60 + (s ?? 0) / 3600);
    };
    const lat = dms(0x0001, 0x0003), lon = dms(0x0002, 0x0004);
    if (lat != null && lon != null) out.gps = `${lat.toFixed(5)},${lon.toFixed(5)}`;
  }
  return out;
}

/** A small JPEG: the visual payload CLIP embeds and the UI shows as a thumbnail. */
export async function makeThumbnail(absPath: string, kind: MediaKind, seekTo: number | null): Promise<Buffer | null> {
  const args = ['-hide_banner', '-loglevel', 'error', '-y'];
  if (kind === 'video') args.push('-ss', String(seekTo ?? 1));
  args.push('-i', absPath, '-frames:v', '1', '-vf', `scale=${config.MEDIA_THUMB_PX}:-2`, '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1');
  const r = await runCapture(ffmpeg(), args, 90_000);
  return r.code === 0 && r.out.length > 0 ? r.out : null;
}

/** Keyframes spread across a clip, so a long video is not judged by frame one. */
export async function keyframes(absPath: string, durationS: number | null): Promise<Array<{ t: number; buf: Buffer }>> {
  const max = config.MEDIA_MAX_FRAMES;
  const interval = config.MEDIA_FRAME_INTERVAL_S;
  const out: Array<{ t: number; buf: Buffer }> = [];
  if (!durationS || durationS <= interval) {
    const buf = await makeThumbnail(absPath, 'video', 1);
    return buf ? [{ t: 1, buf }] : [];
  }
  const count = Math.min(max, Math.max(1, Math.floor(durationS / interval)));
  for (let i = 0; i < count; i++) {
    const t = Math.min(durationS - 0.5, (i + 0.5) * (durationS / count));
    const buf = await makeThumbnail(absPath, 'video', t);
    if (buf) out.push({ t: Number(t.toFixed(2)), buf });
  }
  return out;
}

// ------------------------------------------------------------------ CLIP

type ClipRuntime = {
  imageProcessor: (img: unknown) => Promise<Record<string, unknown>>;
  vision: (i: Record<string, unknown>) => Promise<{ image_embeds: { data: Float32Array } }>;
  tokenizer: (texts: string[], opts?: unknown) => Promise<unknown>;
  text: (i: unknown) => Promise<{ text_embeds: { data: Float32Array } }>;
};

let clipRuntime: ClipRuntime | null = null;
let clipFailed: string | null = null;
/** The most recent per-image/tokenizer failure - surfaced instead of swallowed. */
let lastClipError: string | null = null;

async function clip(): Promise<ClipRuntime | null> {
  if (clipRuntime) return clipRuntime;
  if (clipFailed) return null;
  try {
    const tf = await import('@huggingface/transformers');
    const id = config.CLIP_MODEL;
    // v4 shape: the Processor owns the image pipeline (processor.image_processor)
    // and the tokenizer lives on its own AutoTokenizer - the v3 convenience of
    // `processor(image)` / `processor.tokenizer` is gone.
    const processor = await tf.AutoProcessor.from_pretrained(id);
    const tokenizer = await tf.AutoTokenizer.from_pretrained(id);
    const vision = await tf.CLIPVisionModelWithProjection.from_pretrained(id);
    const text = await tf.CLIPTextModelWithProjection.from_pretrained(id);
    // The published types do not describe the v4 runtime shape precisely (the
    // Processor's image_processor and the model call signatures), so each call is
    // narrowed explicitly here rather than casting the whole object.
    const imgProc = (processor as unknown as { image_processor: (i: unknown) => Promise<Record<string, unknown>> }).image_processor;
    const tokCall = tokenizer as unknown as (t: string[], o?: unknown) => Promise<unknown>;
    const visionCall = vision as unknown as (i: Record<string, unknown>) => Promise<{ image_embeds: { data: Float32Array } }>;
    const textCall = text as unknown as (i: unknown) => Promise<{ text_embeds: { data: Float32Array } }>;
    clipRuntime = {
      imageProcessor: (img) => imgProc(img),
      vision: (i) => visionCall(i),
      tokenizer: (texts, opts) => tokCall(texts, opts),
      text: (i) => textCall(i),
    };
    return clipRuntime;
  } catch (err) {
    clipFailed = (err as Error).message.slice(0, 200);
    return null;
  }
}

export function clipStatus(): { ready: boolean; error: string | null; model: string; last_error: string | null } {
  return { ready: Boolean(clipRuntime), error: clipFailed, model: config.CLIP_MODEL, last_error: lastClipError };
}

function l2(v: Float32Array | number[]): number[] {
  const arr = Array.from(v);
  const n = Math.sqrt(arr.reduce((s, x) => s + x * x, 0)) || 1;
  return arr.map((x) => x / n);
}

/** Images -> 512-d CLIP vectors. Returns [] rather than throwing. */
export async function embedImages(buffers: Buffer[]): Promise<number[][]> {
  const c = await clip();
  if (!c || !buffers.length) return [];
  const tf = await import('@huggingface/transformers');
  const out: number[][] = [];
  for (const buf of buffers) {
    try {
      // RawImage.read() no longer takes a Buffer in v4; a Blob is the documented
      // route in Node and works for the JPEGs ffmpeg hands us.
      const img = await tf.RawImage.fromBlob(new Blob([new Uint8Array(buf)]));
      const inputs = await c.imageProcessor(img);
      const res = await c.vision(inputs);
      out.push(l2(res.image_embeds.data));
    } catch (err) {
      lastClipError = (err as Error).message.slice(0, 160);
    }
  }
  return out;
}

/** Query text -> the same CLIP space, so text can be compared to pictures. */
export async function embedQueryText(text: string): Promise<number[] | null> {
  const c = await clip();
  if (!c) return null;
  try {
    const inputs = await c.tokenizer([text], { padding: true, truncation: true });
    const res = await c.text(inputs);
    return l2(res.text_embeds.data);
  } catch (err) {
    lastClipError = (err as Error).message.slice(0, 160);
    return null;
  }
}

// ------------------------------------------------------------------ indexing

export interface MediaIndexResult {
  documentId: string;
  kind: MediaKind;
  probe: MediaProbe;
  thumb: boolean;
  frames: number;
  error?: string;
}

/**
 * Index one media document: probe, thumbnail, and CLIP vectors for the still (or
 * for keyframes spread across a clip). Rows are upserted so a re-scan of an
 * unchanged file is idempotent.
 */
export async function indexMediaDocument(input: {
  tenantId: string;
  documentId: string;
  rootPath: string;
  externalId: string;
  kind: MediaKind;
  force?: boolean;
}): Promise<MediaIndexResult> {
  const absPath = path.join(input.rootPath, ...input.externalId.split('/'));
  const probe = await probeMedia(absPath, input.kind);

  const existing = await queryAs<{ id: string; frames: number }>(
    input.tenantId,
    `SELECT id::text, frames FROM media_items WHERE document_id = $1`,
    [input.documentId],
  );
  const itemId = existing.rows[0]?.id ?? null;
  if (itemId && existing.rows[0]!.frames > 0 && !input.force) {
    return { documentId: input.documentId, kind: input.kind, probe, thumb: true, frames: existing.rows[0]!.frames };
  }

  // 1. thumbnail (also the image CLIP embeds)
  const seek = input.kind === 'video' ? Math.min(1, (probe.durationS ?? 2) / 2) : null;
  const thumbBuf = await makeThumbnail(absPath, input.kind, seek);
  let thumbKey: string | null = null;
  if (thumbBuf) {
    thumbKey = `media-thumbs/${input.tenantId}/${input.documentId}.jpg`;
    await objectStore().put(thumbKey, thumbBuf, 'image/jpeg').catch(() => undefined);
  }

  // 2. frames to embed
  const frames: Array<{ t: number | null; buf: Buffer }> = [];
  if (thumbBuf) frames.push({ t: input.kind === 'video' ? seek : null, buf: thumbBuf });
  if (input.kind === 'video') {
    const extra = await keyframes(absPath, probe.durationS);
    for (const f of extra) if (frames.length < config.MEDIA_MAX_FRAMES) frames.push({ t: f.t, buf: f.buf });
  }

  // 3. CLIP
  const vectors = await embedImages(frames.map((f) => f.buf));

  // 4. persist
  const upserted = await queryAs<{ id: string }>(
    input.tenantId,
    `INSERT INTO media_items (tenant_id, document_id, kind, width, height, duration_s, codec, fps,
                              file_bytes, taken_at, camera, gps, thumb_key, frames, probe_error)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (document_id) DO UPDATE SET
       kind = EXCLUDED.kind, width = EXCLUDED.width, height = EXCLUDED.height,
       duration_s = EXCLUDED.duration_s, codec = EXCLUDED.codec, fps = EXCLUDED.fps,
       file_bytes = EXCLUDED.file_bytes, taken_at = EXCLUDED.taken_at, camera = EXCLUDED.camera,
       gps = EXCLUDED.gps, thumb_key = EXCLUDED.thumb_key, frames = EXCLUDED.frames,
       probe_error = EXCLUDED.probe_error
     RETURNING id::text`,
    [
      input.tenantId, input.documentId, input.kind, probe.width, probe.height, probe.durationS,
      probe.codec, probe.fps, probe.fileBytes, probe.takenAt, probe.camera, probe.gps,
      thumbKey, vectors.length, probe.error ?? null,
    ],
  );
  const mediaItemId = upserted.rows[0]!.id;

  await queryAs(input.tenantId, `DELETE FROM media_frames WHERE media_item_id = $1`, [mediaItemId]).catch(() => undefined);
  for (let i = 0; i < vectors.length; i++) {
    const lit = `[${vectors[i]!.join(',')}]`;
    await queryAs(
      input.tenantId,
      `INSERT INTO media_frames (tenant_id, media_item_id, frame_index, t_seconds, embedding)
       VALUES ($1,$2,$3,$4,$5::vector) ON CONFLICT (media_item_id, frame_index) DO NOTHING`,
      [input.tenantId, mediaItemId, i, frames[i]?.t ?? null, lit],
    ).catch(() => undefined);
  }

  return { documentId: input.documentId, kind: input.kind, probe, thumb: Boolean(thumbKey), frames: vectors.length, error: probe.error };
}

/** Thumbnail bytes for the UI, resolved by document id (never by path). */
export async function thumbnailFor(tenantId: string, documentId: string): Promise<Buffer | null> {
  const r = await queryAs<{ thumb_key: string | null }>(
    tenantId,
    `SELECT thumb_key FROM media_items WHERE tenant_id = $1 AND document_id = $2`,
    [tenantId, documentId],
  );
  const key = r.rows[0]?.thumb_key;
  if (!key) return null;
  return objectStore().get(key).catch(() => null);
}

// ------------------------------------------------------------------ queue

/**
 * Media indexing is heavy (ffmpeg + CLIP) and must never hold up a scan: files
 * are queued and processed two at a time in the background, so a folder finishes
 * its walk quickly and thumbnails/vectors appear behind it.
 */
const queue: Array<{ tenantId: string; documentId: string; rootPath: string; externalId: string; kind: MediaKind }> = [];
let active = 0;
export const mediaQueueStats = { queued: 0, done: 0, failed: 0, lastError: null as string | null };

export function enqueueMediaIndex(input: {
  tenantId: string; documentId: string; rootPath: string; externalId: string; kind: MediaKind;
}): void {
  queue.push(input);
  mediaQueueStats.queued++;
  void drain();
}

async function drain(): Promise<void> {
  const concurrency = 2;
  while (active < concurrency && queue.length) {
    const job = queue.shift()!;
    active++;
    void indexMediaDocument(job)
      .then((r) => {
        if (r.frames > 0 || r.thumb) mediaQueueStats.done++;
        else { mediaQueueStats.failed++; mediaQueueStats.lastError = r.error ?? 'no thumbnail'; }
      })
      .catch((err) => { mediaQueueStats.failed++; mediaQueueStats.lastError = (err as Error).message.slice(0, 160); })
      .finally(() => { active--; mediaQueueStats.queued--; void drain(); });
  }
}

/**
 * Find indexed media documents that have no visual fingerprint and queue them.
 *
 * This is what repairs a media item whose first CLIP attempt failed (a model that
 * was still downloading, a codec ffmpeg refused): the document is already indexed
 * so a rescan skips it, and without this it would stay invisible to visual search
 * forever.
 */
export async function backfillMedia(tenantId: string, limit = 400): Promise<{ queued: number; candidates: number }> {
  const rows = await queryAs<{ document_id: string; connector: string; path: string | null; mime_type: string | null }>(
    tenantId,
    `SELECT d.id::text AS document_id, d.connector, d.path, d.mime_type
       FROM documents d
       LEFT JOIN media_items mi ON mi.document_id = d.id
      WHERE d.tenant_id = $1 AND d.status = 'indexed'
        AND lower(coalesce(d.mime_type,'')) ~ '^(image|video)/'
        AND (mi.id IS NULL OR mi.frames = 0)
      ORDER BY d.updated_at DESC
      LIMIT $2`,
    [tenantId, limit],
  );

  const sources = new Map<string, string>();
  const srcRows = await queryAs<{ connector: string; root_path: string }>(
    tenantId,
    `SELECT connector, root_path FROM file_sources WHERE tenant_id = $1 AND status <> 'disconnected' AND root_path IS NOT NULL`,
    [tenantId],
  );
  for (const s of srcRows.rows) sources.set(s.connector, s.root_path);

  let queued = 0;
  for (const r of rows.rows) {
    const root = sources.get(r.connector);
    const kind = (r.mime_type ?? '').startsWith('video/') ? 'video' : 'image';
    if (!root || !r.path) continue;
    enqueueMediaIndex({ tenantId, documentId: r.document_id, rootPath: root, externalId: r.path, kind: kind as MediaKind });
    queued++;
  }
  return { queued, candidates: rows.rows.length };
}

export function mediaQueueDepth(): number {
  return queue.length + active;
}
