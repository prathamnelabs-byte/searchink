/**
 * Google Drive setup, driven from the app instead of by hand-editing files.
 *
 * A user connecting their own Drive has to create the OAuth client themselves -
 * that part cannot be automated, because it belongs to their Google account. What
 * CAN be automated is everything after it: taking the two values, writing them
 * into the config, and getting the engine to pick them up. That is this module.
 *
 * Two rules it follows strictly:
 *   - never echo a secret back to the caller (not in responses, not in logs)
 *   - always keep a backup before rewriting the config file
 */
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = path.resolve(here, '..', '..');       // dist/services -> server
export const ENV_FILE = path.join(SERVER_ROOT, '.env');

export const REDIRECT_URI = 'http://127.0.0.1:8790/api/v1/sources/drive/callback';

const GOOGLE_KEYS = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI', 'GOOGLE_AUTH_URL', 'GOOGLE_TOKEN_URL', 'GOOGLE_API_BASE'];
const MARKERS = ['DRIVE STUB', 'Google Drive (real Google endpoints)'];

const REAL_ENDPOINTS = {
  GOOGLE_AUTH_URL: 'https://accounts.google.com/o/oauth2/v2/auth',
  GOOGLE_TOKEN_URL: 'https://oauth2.googleapis.com/token',
  GOOGLE_API_BASE: 'https://www.googleapis.com/drive/v3',
};

export interface DriveSetup {
  /** real credentials present (as opposed to the local test stub) */
  configured: boolean;
  /** currently pointed at the local stub */
  is_stub: boolean;
  connected: boolean;
  account: string | null;
  redirect_uri: string;
  console_url: string;
  missing: string[];
  steps: string[];
  can_save_here: boolean;
}

function envText(): string {
  try {
    return readFileSync(ENV_FILE, 'utf8');
  } catch {
    return '';
  }
}

function currentValue(key: string): string {
  const m = envText().match(new RegExp('^\\s*' + key + '\\s*=\\s*(.*)$', 'm'));
  return (m?.[1] ?? '').trim();
}

export function stubInUse(): boolean {
  const base = currentValue('GOOGLE_API_BASE') || config.GOOGLE_API_BASE || '';
  const id = currentValue('GOOGLE_CLIENT_ID') || config.GOOGLE_CLIENT_ID || '';
  return base.includes('127.0.0.1:9999') || id === 'stub-client-id' || base === '';
}

export function realCredentialsPresent(): boolean {
  const id = currentValue('GOOGLE_CLIENT_ID');
  const secret = currentValue('GOOGLE_CLIENT_SECRET');
  return /\.apps\.googleusercontent\.com$/i.test(id) && secret.length >= 10;
}

export function driveSetup(): DriveSetup {
  const id = currentValue('GOOGLE_CLIENT_ID');
  const secret = currentValue('GOOGLE_CLIENT_SECRET');
  const missing: string[] = [];
  if (!id) missing.push('GOOGLE_CLIENT_ID');
  if (!secret) missing.push('GOOGLE_CLIENT_SECRET');

  return {
    configured: realCredentialsPresent(),
    is_stub: stubInUse(),
    connected: false,                 // filled in by the caller from the DB
    account: null,
    redirect_uri: REDIRECT_URI,
    console_url: 'https://console.cloud.google.com/apis/credentials',
    missing,
    can_save_here: true,
    steps: [
      'In Google Cloud Console create a project, then enable the Google Drive API for it.',
      'OAuth consent screen: User type External, add your own email as a test user.',
      'Click "Publish app" on that screen - otherwise Google expires the connection every 7 days.',
      'Create credentials -> OAuth client ID -> Web application.',
      'Add this Authorised redirect URI exactly: ' + REDIRECT_URI,
      'Paste the Client ID and Client secret below.',
    ],
  };
}

export interface SaveResult {
  ok: boolean;
  error?: string;
  detail?: string;
  backup?: string;
  restart_required?: boolean;
  redirect_uri?: string;
  warnings?: string[];
}

/**
 * Write the client id/secret into the config, pointing at the real Google
 * endpoints. Validates shape first so a typo is caught here and not as a
 * confusing failure during consent.
 */
export function saveDriveCredentials(clientIdRaw: string, clientSecretRaw: string): SaveResult {
  const clientId = (clientIdRaw ?? '').trim();
  const clientSecret = (clientSecretRaw ?? '').trim();
  const warnings: string[] = [];

  if (!clientId || !clientSecret) {
    return { ok: false, error: 'missing_values', detail: 'Both the Client ID and the Client secret are required.' };
  }
  if (!/\.apps\.googleusercontent\.com$/i.test(clientId)) {
    return {
      ok: false, error: 'bad_client_id',
      detail: 'That does not look like a Google OAuth Client ID - it should end with .apps.googleusercontent.com. Yours ends with "' + clientId.slice(-28) + '".',
    };
  }
  if (clientSecret.length < 10) {
    return { ok: false, error: 'bad_client_secret', detail: 'The Client secret looks too short.' };
  }
  if (!/^GOCSPX-/i.test(clientSecret)) {
    warnings.push('The secret does not start with GOCSPX- - older clients use a different prefix, so this may still be fine.');
  }

  if (!existsSync(ENV_FILE)) {
    return { ok: false, error: 'no_env_file', detail: 'Could not find ' + ENV_FILE + ' - start the engine once to create it.' };
  }

  const original = envText();
  const backup = ENV_FILE + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-');
  try {
    copyFileSync(ENV_FILE, backup);
  } catch (e) {
    return { ok: false, error: 'backup_failed', detail: String(e) };
  }

  // drop every existing Google line (stub or real) plus our marker comments
  const kept: string[] = [];
  for (const line of original.split(/\r?\n/)) {
    if (MARKERS.some((m) => line.includes(m))) continue;
    if (new RegExp('^\\s*(' + GOOGLE_KEYS.join('|') + ')\\s*=').test(line)) continue;
    kept.push(line);
  }
  while (kept.length && !kept[kept.length - 1]!.trim()) kept.pop();

  const block = [
    '',
    '# ---- Google Drive (real Google endpoints) ----',
    'GOOGLE_CLIENT_ID=' + clientId,
    'GOOGLE_CLIENT_SECRET=' + clientSecret,
    'GOOGLE_REDIRECT_URI=' + REDIRECT_URI,
    ...Object.entries(REAL_ENDPOINTS).map(([k, v]) => k + '=' + v),
    '',
  ];
  try {
    writeFileSync(ENV_FILE, kept.join('\n') + '\n' + block.join('\n'), 'utf8');
  } catch (e) {
    return { ok: false, error: 'write_failed', detail: String(e) };
  }

  return { ok: true, backup, restart_required: true, redirect_uri: REDIRECT_URI, warnings };
}

/** Put the local stub back (used by tests and by "I want to go back"). */
export function restoreStub(): SaveResult {
  const original = envText();
  const backup = ENV_FILE + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-');
  copyFileSync(ENV_FILE, backup);
  const kept: string[] = [];
  for (const line of original.split(/\r?\n/)) {
    if (MARKERS.some((m) => line.includes(m))) continue;
    if (new RegExp('^\\s*(' + GOOGLE_KEYS.join('|') + ')\\s*=').test(line)) continue;
    kept.push(line);
  }
  while (kept.length && !kept[kept.length - 1]!.trim()) kept.pop();
  const block = [
    '',
    '# ---- PSE DRIVE STUB (local test endpoints; remove these 5 lines for real Google) ----',
    'GOOGLE_CLIENT_ID=stub-client-id',
    'GOOGLE_CLIENT_SECRET=stub-client-secret',
    'GOOGLE_REDIRECT_URI=' + REDIRECT_URI,
    'GOOGLE_AUTH_URL=http://127.0.0.1:9999/auth',
    'GOOGLE_TOKEN_URL=http://127.0.0.1:9999/token',
    'GOOGLE_API_BASE=http://127.0.0.1:9999/drive/v3',
    '',
  ];
  writeFileSync(ENV_FILE, kept.join('\n') + '\n' + block.join('\n'), 'utf8');
  return { ok: true, backup, restart_required: true };
}

/** The values the UI should show - the secret is never returned. */
export function driveCredentialsMasked(): { client_id: string | null; secret_set: boolean } {
  const id = currentValue('GOOGLE_CLIENT_ID');
  const secret = currentValue('GOOGLE_CLIENT_SECRET');
  return {
    client_id: id && id !== 'stub-client-id' ? id : null,
    secret_set: Boolean(secret) && secret !== 'stub-client-secret',
  };
}
