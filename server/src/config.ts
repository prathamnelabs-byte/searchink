/**
 * Environment loading and validation.
 *
 * Task 0.2 requires dotenv; this module is the single place env is read, so a
 * missing variable fails loudly at boot rather than at first use.
 */
import 'dotenv/config';
import { z } from 'zod';

const Schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(8790),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  SESSION_SECRET: z.string().min(8, 'SESSION_SECRET must be at least 8 characters'),

  // Task 0.9. When these are absent we fall back to a single development user,
  // which the plan explicitly allows: "If it overruns, hardcode one dev user
  // behind a flag and come back in Phase 2."
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_CLIENT_SECRET: z.string().optional(),
  OIDC_REDIRECT_URI: z.string().optional(),
  OIDC_ISSUER: z.string().default('https://accounts.google.com'),

  DEV_USER_EMAIL: z.string().email().default('prathamnelabs@gmail.com'),
  DEV_TENANT_SLUG: z.string().default('nelabs'),
  /**
   * A SECOND account with different access, seeded in Phase 2 so the leak test
   * (task 2.7) exercises two real principals rather than a mocked one.
   */
  SECOND_USER_EMAIL: z.string().email().default('priya@nelabs.example'),



  // ---- task 4.1 - connector OAuth (Google Drive)
  /**
   * Falls back to the OIDC login client when no separate one is configured:
   * one Google Cloud client can serve both, and NeLabs has only one in any
   * case. The plan timeboxes OIDC to two days (its ⚠ note), so a second
   * hardcoded client is not worth its own ceremony.
   */
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REDIRECT_URI: z.string().optional(),
  /** Drive read scope. Readonly: this product indexes, it never writes back. */
  GOOGLE_SCOPES: z
    .string()
    .default('https://www.googleapis.com/auth/drive.readonly'),
  /**
   * Endpoint overrides. These exist so the token exchange and refresh can be
   * exercised against a local stub - the OAuth MECHANICS are verifiable here,
   * while Google itself is not reachable without a client credential.
   * Production leaves them unset and gets Google's real endpoints.
   */
  GOOGLE_AUTH_URL: z
    .string()
    .default('https://accounts.google.com/o/oauth2/v2/auth'),
  GOOGLE_TOKEN_URL: z
    .string()
    .default('https://oauth2.googleapis.com/token'),
  GOOGLE_API_BASE: z.string().default('https://www.googleapis.com/drive/v3'),

  // ---- task 3.1 - object storage (original bytes out of Postgres)
  /**
   * The plan specifies MinIO on the VPS or Backblaze B2. Both are
   * S3-compatible, so `s3` is the production setting. `local` writes to a
   * filesystem directory instead, which exists so the task's Done-when can be
   * verified without the VPS or a bucket credential. It is NOT a substitute
   * for the bucket in production: it has no replication, no lifecycle and no
   * separate failure domain.
   */
  OBJECT_STORE: z.enum(['local', 's3']).default('local'),
  S3_BUCKET: z.string().default('nelabs-documents'),
  S3_ENDPOINT: z.string().optional(),   // required for MinIO (path-style URL)
  S3_REGION: z.string().default('auto'),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  /** Base URL the local store's signed URLs are issued under. */
  OBJECT_BASE_URL: z.string().default('http://127.0.0.1:8790'),
  /** Where the local store keeps bytes. */
  OBJECT_DIR: z.string().default('./.data/objects'),
  /** How long a signed content URL lives (task 3.4: 5 minutes). */
  SIGNED_URL_TTL_SECONDS: z.coerce.number().int().positive().default(300),

  // Task 0.11 - the watched folder the filesystem adapter reads.
  WATCH_DIR: z.string().default('./.data/watch'),
  // ---- media (images + videos) ----
  /** ffprobe/ffmpeg binaries. Both ship with ffmpeg; override if not on PATH. */
  FFPROBE_BIN: z.string().default('ffprobe'),
  FFMPEG_BIN: z.string().default('ffmpeg'),
  /** CLIP model used for image/video fingerprints (512-d, runs locally). */
  CLIP_MODEL: z.string().default('Xenova/clip-vit-base-patch32'),
  /** Thumbnail width in px; the same JPEG is shown and embedded. */
  MEDIA_THUMB_PX: z.coerce.number().min(64).max(1024).default(384),
  /** Frames sampled per video, and how far apart. */
  MEDIA_MAX_FRAMES: z.coerce.number().min(1).max(24).default(8),
  MEDIA_FRAME_INTERVAL_S: z.coerce.number().min(1).max(600).default(30),
  /** Below this CLIP cosine similarity a picture is not considered a match. */
  MEDIA_MIN_SIM: z.coerce.number().min(0).max(1).default(0.22),

  // ---- assistant / language model ----
  /** auto = a local Ollama if it answers, otherwise a configured gateway/key. */
  LLM_PROVIDER: z.enum(['auto', 'ollama', 'openai', 'anthropic', 'gemini', 'deepseek', 'none']).default('auto'),
  /** Any OpenAI-compatible endpoint: your LiteLLM gateway, vLLM, LM Studio... */
  LLM_BASE_URL: z.string().optional(),
  LLM_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().optional(),
  /** Local Ollama model used when nothing else is configured. */
  OLLAMA_MODEL: z.string().default('qwen2.5:3b'),
  LLM_TIMEOUT_S: z.coerce.number().min(5).max(900).default(120),

  /** How often the background index pass runs. Spec asks for every 5-10 minutes. */
  INDEX_INTERVAL_MINUTES: z.coerce.number().min(1).max(240).default(7),
});

const parsed = Schema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((i) => `  - ${i.path.join('.') || '(root)'}: ${i.message}`)
    .join('\n');
  // Fail at boot: a missing DATABASE_URL should never surface as a 500 later.
  throw new Error(`Invalid environment configuration:\n${issues}`);
}

export const config = parsed.data;

/** True when real OIDC is configured; false means the dev-user fallback is in use. */
export const oidcConfigured = Boolean(
  config.OIDC_CLIENT_ID && config.OIDC_CLIENT_SECRET && config.OIDC_REDIRECT_URI,
);

export const isProduction = config.NODE_ENV === 'production';
