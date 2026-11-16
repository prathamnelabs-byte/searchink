/**
 * Connector OAuth (plan task 4.1).
 *
 * Done when: "a token survives a restart and refreshes without a user present."
 *
 * The three parts of that sentence are the whole design:
 *
 *   survives a restart  -> nothing lives only in memory; tokens are persisted
 *                          ENCRYPTED in connector_accounts (task 4.1), so the
 *                          process can be killed and restarted freely.
 *   without a user      -> refresh is a server-side call using the stored
 *   present                refresh token. No browser, no cookie, no redirect:
 *                          a background sync at 3am must not need anyone awake.
 *   refreshes           -> getAccessToken() treats the stored access token as
 *                          already-dead-after-expiry and proactively refreshes
 *                          shortly before it lapses, because a token that dies
 *                          mid-request surfaces as a confusing provider error.
 *
 * CONFIGURATION: GOOGLE_CLIENT_ID / _SECRET are required for the real flow.
 * They are absent here, so the ENDPOINTS are overridable instead - which lets
 * the exchange and refresh mechanics be verified against a local stub while
 * being explicit that the Google round-trip itself has not been proven.
 */
import { config } from '../config.js';
import { query, queryAs } from '../db.js';
import { decryptToken, encryptToken } from './tokenCrypto.js';

/** Refresh this many seconds early; a token that lapses mid-request is worse. */
const REFRESH_MARGIN_SECONDS = 60;

export interface TokenSet {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
}

export interface ConnectorAccount {
  id: number;
  tenant_id: string;
  connector: string;
  external_account_id: string;
  email: string | null;
  token_expires_at: Date;
  status: string;
  cursor: string | null;
  last_synced_at: Date | null;
}

export class ConnectorNotConfiguredError extends Error {
  constructor() {
    super(
      'GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET are not set. The OAuth ' +
        'framework is wired and stores tokens encrypted, but the Google ' +
        'round-trip cannot run without a client credential.',
    );
    this.name = 'ConnectorNotConfiguredError';
  }
}

function clientId(): string {
  const id = config.GOOGLE_CLIENT_ID ?? config.OIDC_CLIENT_ID;
  if (!id) throw new ConnectorNotConfiguredError();
  return id;
}

function clientSecret(): string {
  const secret = config.GOOGLE_CLIENT_SECRET ?? config.OIDC_CLIENT_SECRET;
  if (!secret) throw new ConnectorNotConfiguredError();
  return secret;
}

function redirectUri(): string {
  return (
    config.GOOGLE_REDIRECT_URI ??
    config.OIDC_REDIRECT_URI ??
    `${config.OBJECT_BASE_URL}/connectors/gdrive/callback`
  );
}

/** The URL the user is sent to in order to authorise Drive access. */
export function authorizeUrl(state: string): string {
  const u = new URL(config.GOOGLE_AUTH_URL);
  u.searchParams.set('client_id', clientId());
  u.searchParams.set('redirect_uri', redirectUri());
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', config.GOOGLE_SCOPES);
  u.searchParams.set('access_type', 'offline'); // REQUIRED: gets a refresh_token
  u.searchParams.set('prompt', 'consent'); // required once to obtain refresh_token
  u.searchParams.set('state', state); // CSRF; echoed back on callback
  return u.toString();
}

/**
 * Exchange an authorization code for tokens (POST to the token endpoint).
 *
 * `application/x-www-form-urlencoded`, which is what Google requires and what
 * every OAuth provider in practice expects.
 */
export async function exchangeCode(code: string): Promise<TokenSet> {
  return postToken({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri(),
    client_id: clientId(),
    client_secret: clientSecret(),
  });
}

/** Refresh using ONLY the stored refresh token - no user, no browser. */
export async function refreshAccessToken(refreshToken: string): Promise<TokenSet> {
  return postToken({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId(),
    client_secret: clientSecret(),
  });
}

async function postToken(params: Record<string, string>): Promise<TokenSet> {
  const res = await fetch(config.GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`token endpoint ${res.status}: ${body.slice(0, 300)}`);
  }
  return (await res.json()) as TokenSet;
}

/**
 * Persist tokens for an account, encrypted at rest (task 4.1).
 *
 * A `refresh_token` in the response REPLACES the stored one; Google omits it on
 * some refreshes, and overwriting with `undefined` would permanently lose the
 * only credential that works without a user present.
 */
export async function storeTokens(input: {
  tenantId: string;
  connector: string;
  externalAccountId: string;
  email?: string | null;
  tokens: TokenSet;
  scopes?: string[];
}): Promise<number> {
  const expiresAt = new Date(Date.now() + (input.tokens.expires_in ?? 3600) * 1000);
  const nowEnc = encryptToken(input.tokens.access_token);
  const scopes = input.scopes ?? (input.tokens.scope ? input.tokens.scope.split(' ') : []);

  const existing = await queryAs<{ id: number; refresh_token_encrypted: string }>(
    input.tenantId,
    `SELECT id, refresh_token_encrypted FROM connector_accounts
      WHERE tenant_id = $1 AND connector = $2 AND external_account_id = $3`,
    [input.tenantId, input.connector, input.externalAccountId],
  );

  if (existing.rows[0]) {
    const keep = input.tokens.refresh_token
      ? encryptToken(input.tokens.refresh_token)
      : existing.rows[0].refresh_token_encrypted;
    await query(
      `UPDATE connector_accounts
          SET access_token_encrypted = $1,
              refresh_token_encrypted = $2,
              token_expires_at = $3,
              scopes = $4,
              email = COALESCE($5, email),
              status = 'active',
              error = NULL,
              updated_at = now()
        WHERE id = $6`,
      [nowEnc, keep, expiresAt, scopes, input.email ?? null, existing.rows[0].id],
    );
    return existing.rows[0].id;
  }

  if (!input.tokens.refresh_token) {
    // Without a refresh token the account would need a user present to renew -
    // exactly what this task forbids - so refuse to store a login that will
    // silently rot.
    throw new Error(
      'provider returned no refresh_token; access_type=offline and prompt=consent ' +
        'are required or the token cannot refresh without a user present',
    );
  }

  const ins = await query<{ id: number }>(
    `INSERT INTO connector_accounts
       (tenant_id, connector, external_account_id, email,
        access_token_encrypted, refresh_token_encrypted, token_expires_at, scopes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING id`,
    [
      input.tenantId,
      input.connector,
      input.externalAccountId,
      input.email ?? null,
      nowEnc,
      encryptToken(input.tokens.refresh_token),
      expiresAt,
      scopes,
    ],
  );
  return ins.rows[0]!.id;
}

export async function getAccount(
  tenantId: string,
  connector: string,
): Promise<ConnectorAccount | null> {
  const res = await queryAs<ConnectorAccount>(
    tenantId,
    `SELECT id, tenant_id, connector, external_account_id, email,
            token_expires_at, status, cursor, last_synced_at
       FROM connector_accounts
      WHERE tenant_id = $1 AND connector = $2 AND status = 'active'
      ORDER BY id LIMIT 1`,
    [tenantId, connector],
  );
  return res.rows[0] ?? null;
}

/**
 * A usable access token for this tenant/connector, refreshing if needed.
 *
 * THE HEART OF THE DONE-WHEN: this runs inside a background sync, with no
 * request, no cookie and no user. If the stored token has expired, it is
 * decrypted, exchanged for a fresh one, and the new value is written back
 * encrypted - so the next restart picks up where this one left off.
 */
export async function getAccessToken(
  tenantId: string,
  connector: string,
): Promise<{ accountId: number; token: string }> {
  const account = await getAccount(tenantId, connector);
  if (!account) throw new Error(`no active ${connector} account for this tenant`);
  if (account.status !== 'active') throw new Error(`connector account is ${account.status}`);

  const expiresAt = account.token_expires_at instanceof Date
    ? account.token_expires_at
    : new Date(account.token_expires_at);
  const needsRefresh = expiresAt.getTime() - Date.now() <= REFRESH_MARGIN_SECONDS * 1000;

  if (!needsRefresh) {
    const row = await query<{ enc: string }>(
      'SELECT access_token_encrypted AS enc FROM connector_accounts WHERE id = $1',
      [account.id],
    );
    return { accountId: account.id, token: decryptToken(row.rows[0]!.enc) };
  }

  const raw = await query<{ refresh: string }>(
    'SELECT refresh_token_encrypted AS refresh FROM connector_accounts WHERE id = $1',
    [account.id],
  );
  const refreshToken = decryptToken(raw.rows[0]!.refresh);

  // No user present: refresh token alone.
  const tokens = await refreshAccessToken(refreshToken);
  const newAccess = tokens.access_token;
  const expiresAtNew = new Date(Date.now() + (tokens.expires_in ?? 3600) * 1000);

  await query(
    `UPDATE connector_accounts
        SET access_token_encrypted = $1,
            refresh_token_encrypted = COALESCE($2, refresh_token_encrypted),
            token_expires_at = $3,
            updated_at = now()
      WHERE id = $4`,
    [
      encryptToken(newAccess),
      tokens.refresh_token ? encryptToken(tokens.refresh_token) : null,
      expiresAtNew,
      account.id,
    ],
  );

  return { accountId: account.id, token: newAccess };
}

/** Task 4.6: mark an account disconnected. Tokens are dropped, not kept. */
export async function disconnect(tenantId: string, connector: string): Promise<number> {
  const res = await query(
    `UPDATE connector_accounts
        SET status = 'revoked',
            access_token_encrypted = '',
            refresh_token_encrypted = '',
            updated_at = now()
      WHERE tenant_id = $1 AND connector = $2 AND status <> 'revoked'`,
    [tenantId, connector],
  );
  return res.rowCount ?? 0;
}
