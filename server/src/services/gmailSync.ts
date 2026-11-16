/**
 * Gmail ingestion.
 *
 * Unlike WhatsApp, email has a supported, stable path: the Gmail API with the
 * read-only scope. This connector indexes the CONVERSATION - subject, sender,
 * recipients, date and body - not merely the attachments that arrive through it,
 * so the assistant can answer questions about what was said.
 *
 * Incremental sync uses Gmail's historyId. Gmail hands out a historyId with every
 * profile and advances it as the mailbox changes; asking for history since a
 * stored id returns precisely the messages added, deleted or relabelled since
 * then. That is cheaper and more correct than re-listing and diffing, and it is
 * what makes a short poll interval viable: each tick asks for the delta, not the
 * whole mailbox.
 *
 * The cursor lives in connector_accounts.cursor, which already exists for exactly
 * this purpose, so the sync survives a restart.
 *
 * Real-time: a 30-second poll of the history endpoint. Gmail also offers push
 * notifications via Cloud Pub/Sub, but that requires a public HTTPS endpoint and
 * a Google Cloud subscription; polling the delta is nearly indistinguishable in
 * practice for a single mailbox and needs no inbound exposure. The trade-off is
 * deliberate, and stated here so the choice is not mistaken for an oversight.
 */
import { queryAs } from '../db.js';
import { getAccessToken, getAccount } from './oauth.js';
import { recordMessage, type IncomingMessage } from './messaging.js';

const CONNECTOR = 'gmail';

function gmailBase(): string {
  return (process.env.GMAIL_API_BASE ?? 'https://gmail.googleapis.com/gmail/v1').replace(/\/$/, '');
}

export interface GmailStatus {
  connected: boolean;
  email: string | null;
  /** Whether the stored token can actually read mail (not just Drive). */
  scope_ok: boolean;
  messages_indexed: number;
  threads: number;
  last_message_at: string | null;
  last_synced_at: string | null;
  cursor: string | null;
  detail: string;
}

export async function gmailStatus(tenantId: string): Promise<GmailStatus> {
  const account = await getAccount(tenantId, CONNECTOR).catch(() => null);
  const counts = await queryAs<{ messages: number; threads: number; last_at: string | null }>(
    tenantId,
    `SELECT (SELECT count(*)::int FROM messages WHERE tenant_id = $1 AND connector = 'gmail') AS messages,
            (SELECT count(*)::int FROM message_threads WHERE tenant_id = $1 AND connector = 'gmail') AS threads,
            (SELECT max(occurred_at) FROM messages WHERE tenant_id = $1 AND connector = 'gmail') AS last_at`,
    [tenantId],
  ).catch(() => ({ rows: [{ messages: 0, threads: 0, last_at: null }] }));
  const c = counts.rows[0] ?? { messages: 0, threads: 0, last_at: null };

  if (!account) {
    return {
      connected: false, email: null, scope_ok: false,
      messages_indexed: c.messages, threads: c.threads, last_message_at: c.last_at,
      last_synced_at: null, cursor: null,
      detail: 'Not connected. Connect the mailbox to index its conversations.',
    };
  }

  // The consent callback resolves the address from the Gmail profile, but that
  // call can fail at connect time (most often because the Gmail API was enabled
  // after the consent was granted) and the placeholder sticks forever, leaving
  // the screen saying "connected" with no address. Resolve it here instead:
  // once, on demand, and store the result so the label becomes real.
  let email = account.email;
  if (!email) {
    email = await resolveOwnAddress(tenantId).catch(() => null);
  }

  const scopes = await queryAs<{ scopes: string[] | string | null }>(
    tenantId,
    'SELECT scopes FROM connector_accounts WHERE tenant_id = $1 AND connector = $2 ORDER BY id LIMIT 1',
    [tenantId, CONNECTOR],
  ).catch(() => ({ rows: [{ scopes: null }] }));
  // `scopes` is a Postgres text[] — the driver hands back a JS array, and
  // Array.includes() is exact-match, so testing the array directly against a
  // short name like 'gmail.readonly' is always false. Join to one string so
  // the check is a substring test against the full scope URLs.
  const rawScopes = scopes.rows[0]?.scopes ?? '';
  const scopeText = Array.isArray(rawScopes) ? rawScopes.join(' ') : String(rawScopes);
  // A Drive-only token cannot read mail. Reporting that specifically, rather
  // than showing "connected but empty", is the difference between an operator
  // knowing to re-consent and them assuming the sync is broken.
  const scope_ok = scopeText.includes('gmail.readonly') || scopeText.includes('mail.google.com');

  return {
    connected: true,
    email,
    scope_ok,
    messages_indexed: c.messages,
    threads: c.threads,
    last_message_at: c.last_at,
    last_synced_at: account.last_synced_at ? String(account.last_synced_at) : null,
    cursor: account.cursor,
    detail: scope_ok
      ? 'Connected. Conversations are indexed as they arrive.'
      : 'Connected, but the permission granted covers Drive only. Re-connect and allow mail access to index conversations.',
  };
}

/** Resolve who owns these messages, for the permission row written per message. */
async function ownerUserId(tenantId: string, accountId: number): Promise<string | null> {
  const r = await queryAs<{ id: string }>(
    tenantId,
    `SELECT u.id::text
       FROM users u
       JOIN connector_accounts a ON a.tenant_id = u.tenant_id
      WHERE a.id = $1 AND (u.email = a.email OR a.email IS NULL)
      ORDER BY (u.email = a.email) DESC NULLS LAST
      LIMIT 1`,
    [accountId],
  ).catch(() => ({ rows: [] as { id: string }[] }));
  if (r.rows[0]) return r.rows[0].id;
  const fallback = await queryAs<{ id: string }>(
    tenantId, 'SELECT id::text FROM users WHERE tenant_id = $1 ORDER BY created_at LIMIT 1', [tenantId],
  ).catch(() => ({ rows: [] as { id: string }[] }));
  return fallback.rows[0]?.id ?? null;
}

interface GmailHeader { name?: string; value?: string }
interface GmailPart {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: GmailHeader[];
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: GmailPart[];
}
interface GmailMessage {
  id?: string;
  threadId?: string;
  labelIds?: string[];
  internalDate?: string;
  snippet?: string;
  payload?: GmailPart;
}

function decodeB64Url(data: string): string {
  try {
    return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  } catch {
    return '';
  }
}

function headerOf(part: GmailPart | undefined, name: string): string | null {
  const h = part?.headers?.find((x) => (x.name ?? '').toLowerCase() === name.toLowerCase());
  return h?.value ?? null;
}

/** Crude but predictable HTML-to-text, for the html-only messages. */
function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Pull the readable body and the attachment names out of the MIME tree.
 *
 * Prefers text/plain: an html-only part is stripped, and a message carrying both
 * uses the plain text, because the stripped html is noisier for both search and
 * for the excerpt the assistant sees.
 */
function extractBody(payload: GmailPart | undefined): { text: string; attachments: string[] } {
  const attachments: string[] = [];
  let plain = '';
  let html = '';

  const walk = (p: GmailPart | undefined) => {
    if (!p) return;
    const mime = (p.mimeType ?? '').toLowerCase();
    const isAttachment = !!(p.filename && p.filename.trim());
    if (isAttachment) {
      attachments.push(p.filename!.trim());
      return; // attachment bytes are not message text
    }
    if (mime === 'text/plain' && p.body?.data) {
      plain += (plain ? '\n' : '') + decodeB64Url(p.body.data);
    } else if (mime === 'text/html' && p.body?.data) {
      html += decodeB64Url(p.body.data);
    }
    for (const child of p.parts ?? []) walk(child);
  };
  walk(payload);

  if (plain.trim()) return { text: plain.trim(), attachments };
  if (html.trim()) return { text: stripHtml(html), attachments };
  return { text: '', attachments };
}

/** "Pratham Ramnani <a@b.com>" -> the two halves. */
function parseAddress(raw: string | null): { name?: string; address?: string } {
  if (!raw) return {};
  const m = raw.match(/^(.*?)[<]\s*([^>]+)\s*[>]\s*$/);
  if (m) {
    const name = (m[1] ?? '').trim().replace(/^"|"$/g, '');
    return { name: name || undefined, address: (m[2] ?? '').trim().toLowerCase() };
  }
  const bare = raw.trim();
  return bare.includes('@') ? { address: bare.toLowerCase() } : { name: bare };
}

function parseAddressList(raw: string | null): { name?: string; address?: string }[] {
  if (!raw) return [];
  return raw
    .split(/,(?![^<]*>)/)
    .map((s) => parseAddress(s.trim()))
    .filter((p) => p.name || p.address);
}

function toIncoming(tenantId: string, m: GmailMessage, myAddress: string | null): IncomingMessage | null {
  if (!m.id || !m.threadId) return null;
  const { text, attachments } = extractBody(m.payload);
  const subject = headerOf(m.payload, 'subject');
  const from = parseAddress(headerOf(m.payload, 'from'));
  const to = parseAddressList(headerOf(m.payload, 'to'));
  const snippet = m.snippet ?? '';

  // A message with no extractable body is still worth a row: the subject and
  // snippet carry meaning, and dropping it would silently lose a real email.
  const body = text || snippet;
  if (!body.trim() && !subject) return null;

  const occurred = m.internalDate
    ? new Date(Number(m.internalDate))
    : headerOf(m.payload, 'date')
      ? new Date(headerOf(m.payload, 'date')!)
      : new Date();

  const mine = myAddress && from.address === myAddress.toLowerCase();
  return {
    externalId: m.id,
    externalThreadId: m.threadId,
    threadTitle: subject ?? undefined,
    direction: mine ? 'out' : 'in',
    senderName: from.name,
    senderAddress: from.address,
    recipients: to,
    occurredAt: Number.isNaN(occurred.getTime()) ? new Date() : occurred,
    subject: subject ?? undefined,
    bodyText: body,
    hasAttachments: attachments.length > 0,
    attachmentNames: attachments,
  };
}

async function gmailGet(
  path: string, token: string,
): Promise<{ ok: boolean; status: number; body: any; error?: string }> {
  try {
    const res = await fetch(`${gmailBase()}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return { ok: false, status: res.status, body: null, error: `${res.status} ${detail.slice(0, 200)}` };
    }
    return { ok: true, status: res.status, body: await res.json() };
  } catch (err) {
    return { ok: false, status: 0, body: null, error: err instanceof Error ? err.message : String(err) };
  }
}

async function saveCursor(tenantId: string, accountId: number, cursor: string): Promise<void> {
  await queryAs(
    tenantId,
    'UPDATE connector_accounts SET cursor = $2, last_synced_at = now(), status = $3 WHERE id = $1',
    [accountId, cursor, 'active'],
  );
}

/**
 * First run: establish the history baseline and pull recent mail.
 *
 * The cursor is written BEFORE the backfill. Gmail's history stream only goes
 * back a bounded time, so recording the baseline first means anything arriving
 * during the backfill is still picked up by the next incremental pass rather
 * than being lost in the gap between the two.
 */
export async function backfillGmail(
  tenantId: string, days = 90, maxMessages = 800,
): Promise<{ indexed: number; threads: number; errors: string[]; note?: string }> {
  const { accountId, token } = await getAccessToken(tenantId, CONNECTOR);
  const me = await gmailGet('/users/me/profile', token);
  if (!me.ok) return { indexed: 0, threads: 0, errors: [me.error ?? 'profile failed'] };
  const myAddress: string | null = me.body?.emailAddress ?? null;
  const owner = await ownerUserId(tenantId, accountId);

  if (me.body?.historyId) await saveCursor(tenantId, accountId, String(me.body.historyId));

  const since = Math.floor(Date.now() / 1000) - days * 86400;
  const ids: { id: string }[] = [];
  let pageToken: string | undefined;
  do {
    const q = encodeURIComponent(`after:${since} -in:chats`);
    const p = `/users/me/messages?q=${q}&maxResults=100${pageToken ? `&pageToken=${pageToken}` : ''}`;
    const list = await gmailGet(p, token);
    if (!list.ok) return { indexed: 0, threads: 0, errors: [list.error ?? 'list failed'] };
    for (const m of list.body?.messages ?? []) ids.push(m);
    pageToken = list.body?.nextPageToken;
  } while (pageToken && ids.length < maxMessages);

  let indexed = 0, skipped = 0;
  const errors: string[] = [];
  const seenThreads = new Set<string>();

  for (const item of ids.slice(0, maxMessages)) {
    const full = await gmailGet(`/users/me/messages/${item.id}?format=full`, token);
    if (!full.ok) {
      if (errors.length < 3) errors.push(full.error ?? 'message fetch failed');
      continue;
    }
    const inc = toIncoming(tenantId, full.body as GmailMessage, myAddress);
    if (!inc) continue;
    try {
      const res = await recordMessage(tenantId, CONNECTOR, owner, inc);
      seenThreads.add(inc.externalThreadId);
      if (res.status === 'skipped') skipped++; else indexed++;
    } catch (err) {
      if (errors.length < 3) errors.push(err instanceof Error ? err.message : String(err));
    }
    // Yield between messages: each one parses, embeds and writes, and a long
    // backfill must not starve the HTTP server serving searches.
    await new Promise((r) => setTimeout(r, 5));
  }

  return {
    indexed, threads: seenThreads.size, errors,
    note: skipped ? `${skipped} already indexed` : undefined,
  };
}

/**
 * Incremental sync: ask Gmail what changed since the stored history id.
 *
 * A 404 from the history endpoint means the stored id has aged out of Gmail's
 * retention window. Recovery is to re-baseline from the current profile rather
 * than to fail forever, so a mailbox left unsynced for months heals itself.
 */
/**
 * Resolve the mailbox's own address from Gmail and persist it, so a connection
 * whose identity call failed at consent time stops showing a blank label.
 * Idempotent: it only runs while the stored address is missing.
 */
export async function resolveOwnAddress(tenantId: string): Promise<string | null> {
  const { accountId, token } = await getAccessToken(tenantId, CONNECTOR);
  const profile = await gmailGet('/users/me/profile', token);
  const address: string | null = profile.body?.emailAddress ?? null;
  if (!address) return null;
  await queryAs(
    tenantId,
    `UPDATE connector_accounts SET email = $2 WHERE id = $1`,
    [accountId, address],
  ).catch(() => undefined);
  return address;
}

export async function syncGmail(tenantId: string): Promise<{
  indexed: number; threads: number; newCursor: string | null; errors: string[];
}> {
  const { accountId, token } = await getAccessToken(tenantId, CONNECTOR);
  const account = await getAccount(tenantId, CONNECTOR);
  let cursor = account?.cursor ?? null;

  if (!cursor) {
    const b = await backfillGmail(tenantId);
    return { indexed: b.indexed, threads: b.threads, newCursor: null, errors: b.errors };
  }

  const profile = await gmailGet('/users/me/profile', token);
  const myAddress: string | null = profile.body?.emailAddress ?? null;
  const owner = await ownerUserId(tenantId, accountId);

  const hist = await gmailGet(
    `/users/me/history?startHistoryId=${encodeURIComponent(cursor)}&maxResults=500`, token,
  );

  if (!hist.ok) {
    if (hist.status === 404) {
      const b = await backfillGmail(tenantId, 14, 200);
      return {
        indexed: b.indexed, threads: b.threads, newCursor: null,
        errors: ['history cursor expired — re-baselined'],
      };
    }
    return { indexed: 0, threads: 0, newCursor: cursor, errors: [hist.error ?? 'history failed'] };
  }

  const added = new Set<string>();
  for (const h of hist.body?.history ?? []) {
    for (const a of h.messagesAdded ?? []) {
      if (a.message?.id) added.add(String(a.message.id));
    }
  }

  let indexed = 0;
  const errors: string[] = [];
  const seenThreads = new Set<string>();

  for (const id of added) {
    const full = await gmailGet(`/users/me/messages/${id}?format=full`, token);
    if (!full.ok) continue;
    const inc = toIncoming(tenantId, full.body as GmailMessage, myAddress);
    if (!inc) continue;
    try {
      const res = await recordMessage(tenantId, CONNECTOR, owner, inc);
      seenThreads.add(inc.externalThreadId);
      if (res.status === 'indexed') indexed++;
    } catch (err) {
      if (errors.length < 3) errors.push(err instanceof Error ? err.message : String(err));
    }
    await new Promise((r) => setTimeout(r, 5));
  }

  const newCursor = hist.body?.historyId ? String(hist.body.historyId) : cursor;
  if (newCursor) await saveCursor(tenantId, accountId, newCursor);

  return { indexed, threads: seenThreads.size, newCursor, errors };
}
