/**
 * Object storage (plan task 3.1).
 *
 * Done when: "the original bytes are in the bucket and `documents.object_key`
 * points at them."
 *
 * WHY THIS EXISTS: Phase 0 stored nothing but a content hash - the bytes lived
 * only in the watched folder, so task 3.4's signed URL had nothing to point
 * at. Moving bytes out of Postgres (and out of the ingest folder) is what lets
 * content be served directly rather than proxied through the API.
 *
 * TWO BACKENDS, deliberately:
 *   s3     - MinIO or Backblaze B2, both S3-compatible. This is what the plan
 *            names and what production is set to.
 *   local  - a directory, with HMAC-signed expiring URLs issued by this
 *            service. It exists so 3.1/3.4 can be VERIFIED here: the VPS that
 *            would run MinIO times out and no B2 credential exists. It is a
 *            development backend, not a cheap production one - no replication,
 *            no lifecycle rules, and the bytes still sit on the app's disk.
 *
 * The interface is the same either way, so switching to the bucket is
 * configuration and never a code change.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

export interface ObjectStore {
  readonly kind: 's3' | 'local';
  /** Store bytes under a key. Idempotent: same key overwrites. */
  put(key: string, data: Buffer, contentType: string): Promise<void>;
  /** Read bytes back, or null when absent. */
  get(key: string): Promise<Buffer | null>;
  exists(key: string): Promise<boolean>;
  /**
   * A URL that serves `key` for `ttlSeconds` and then refuses.
   * Never returns the bytes themselves.
   */
  signedUrl(key: string, ttlSeconds?: number): Promise<string>;
}

/**
 * A stable, traversal-safe object key.
 *
 * Built from the connector path so two tenants never collide, and with `..`
 * neutralised: externalIds come from a source we do not control, and a key
 * like `../../etc/thing` must not write outside the bucket prefix.
 */
export function objectKeyFor(
  tenantId: string,
  connector: string,
  externalId: string,
): string {
  const safe = externalId
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\.\./g, '_');
  // Windows rejects ':' in a path segment, and a connector name is free text
  // ("local:pse-test-files" was the first to hit this). Sanitise per segment so
  // any connector is safe to store, not just the ones we ship today.
  const clean = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '_');
  return `${clean(tenantId)}/${clean(connector)}/${safe}`;
}

// ---------------------------------------------------------------------------
// Local filesystem backend (development)
// ---------------------------------------------------------------------------

/**
 * HMAC over `key:expiry`, keyed by the session secret.
 *
 * The same construction as a session cookie, because it plays the same role:
 * a value the client can present but not forge. Compared in constant time so
 * the signature cannot be probed byte by byte.
 */
export function signLocal(key: string, expiresAt: number): string {
  return crypto
    .createHmac('sha256', config.SESSION_SECRET)
    .update(`${key}:${expiresAt}`)
    .digest('base64url');
}

/** Verify a local signed URL. Returns true only while the URL is unexpired. */
export function verifyLocal(key: string, expiresAt: number, sig: string): boolean {
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return false;
  const expected = signLocal(key, expiresAt);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  // Length check first: timingSafeEqual throws on a length mismatch.
  if (a.length !== b.length) return false;
  if (!crypto.timingSafeEqual(a, b)) return false;
  return expiresAt * 1000 > Date.now();
}

class LocalObjectStore implements ObjectStore {
  readonly kind = 'local' as const;
  private readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  private resolve(key: string): string {
    const abs = path.resolve(this.root, key);
    // Defence in depth: the key was already sanitised, but a store that writes
    // bytes should never trust that alone.
    if (abs !== this.root && !abs.startsWith(this.root + path.sep)) {
      throw new Error(`object key escapes the store root: ${key}`);
    }
    return abs;
  }

  async put(key: string, data: Buffer): Promise<void> {
    const abs = this.resolve(key);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, data);
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return await fs.readFile(this.resolve(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
  }

  signedUrl(key: string, ttlSeconds?: number): Promise<string> {
    const ttl = ttlSeconds ?? config.SIGNED_URL_TTL_SECONDS;
    const exp = Math.floor(Date.now() / 1000) + ttl;
    const sig = signLocal(key, exp);
    const encoded = key.split('/').map(encodeURIComponent).join('/');
    return Promise.resolve(
      `${config.OBJECT_BASE_URL}/objects/${encoded}?exp=${exp}&sig=${encodeURIComponent(sig)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// S3-compatible backend (production: MinIO or Backblaze B2)
// ---------------------------------------------------------------------------

class S3ObjectStore implements ObjectStore {
  readonly kind = 's3' as const;
  private client: import('@aws-sdk/client-s3').S3Client | null = null;

  private async sdk() {
    if (this.client) return this.client;
    const { S3Client } = await import('@aws-sdk/client-s3');
    this.client = new S3Client({
      region: config.S3_REGION,
      ...(config.S3_ENDPOINT
        ? {
            endpoint: config.S3_ENDPOINT,
            // MinIO is single-bucket path-style; virtual-host style would
            // try to resolve bucket.localhost.
            forcePathStyle: true,
          }
        : {}),
      credentials:
        config.S3_ACCESS_KEY_ID && config.S3_SECRET_ACCESS_KEY
          ? {
              accessKeyId: config.S3_ACCESS_KEY_ID,
              secretAccessKey: config.S3_SECRET_ACCESS_KEY,
            }
          : undefined,
    });
    return this.client;
  }

  async put(key: string, data: Buffer, contentType: string): Promise<void> {
    const { PutObjectCommand } = await import('@aws-sdk/client-s3');
    const s3 = await this.sdk();
    await s3.send(
      new PutObjectCommand({
        Bucket: config.S3_BUCKET,
        Key: key,
        Body: data,
        ContentType: contentType,
      }),
    );
  }

  async get(key: string): Promise<Buffer | null> {
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    const s3 = await this.sdk();
    try {
      const res = await s3.send(
        new GetObjectCommand({ Bucket: config.S3_BUCKET, Key: key }),
      );
      if (!res.Body) return null;
      const bytes = await res.Body.transformToByteArray();
      return Buffer.from(bytes);
    } catch (err) {
      const name = (err as { name?: string }).name;
      if (name === 'NoSuchKey' || name === 'NotFound') return null;
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.get(key)) !== null;
  }

  async signedUrl(key: string, ttlSeconds?: number): Promise<string> {
    const { GetObjectCommand } = await import('@aws-sdk/client-s3');
    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
    const s3 = await this.sdk();
    return getSignedUrl(
      s3,
      new GetObjectCommand({ Bucket: config.S3_BUCKET, Key: key }),
      { expiresIn: ttlSeconds ?? config.SIGNED_URL_TTL_SECONDS },
    );
  }
}

let cached: ObjectStore | null = null;

export function objectStore(): ObjectStore {
  if (!cached) {
    cached =
      config.OBJECT_STORE === 's3'
        ? new S3ObjectStore()
        : new LocalObjectStore(config.OBJECT_DIR);
  }
  return cached;
}
