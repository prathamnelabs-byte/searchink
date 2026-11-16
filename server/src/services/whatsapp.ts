/**
 * WhatsApp ingress.
 *
 * WhatsApp publishes no supported way to read a personal account's messages, so
 * this connector is written as a PLUGGABLE STRATEGY rather than a single
 * implementation. Which one runs is sir's decision, and the trade-off is real:
 *
 *   'none'          nothing is configured. The conversation view simply shows no
 *                   WhatsApp threads, and the status explains why.
 *
 *   'business-api'  the official WhatsApp Business Cloud API. Stable, supported,
 *                   no risk to the account - but it sees ONLY messages sent to a
 *                   business number. It cannot read existing chats or history, so
 *                   it cannot answer "what did we discuss last month".
 *
 *   'web-bridge'    reads from a bridge process that owns a WhatsApp Web session.
 *                   This is the only option that delivers real-time access to
 *                   real conversations. The fragility and the terms-of-service
 *                   risk are REAL: WhatsApp can change the page and break it, and
 *                   the number can be restricted. That risk is why the bridge is
 *                   a SEPARATE process behind WHATSAPP_BRIDGE_URL rather than
 *                   code in this server - this server stays stable, and the part
 *                   that can break or be banned is isolated and clearly opt-in.
 *
 * The bridge contract is deliberately tiny: GET <url>/messages?cursor=<n>
 * returning { cursor, messages: [{ id, thread_id, thread_title, direction,
 * sender_name, sender_address, occurred_at, body, has_attachments,
 * attachment_names }] }. Anything that can produce that shape works, which means
 * the choice of bridge technology stays open.
 */
import { queryAs } from '../db.js';
import type { IncomingMessage } from './messaging.js';
import { recordMessage } from './messaging.js';

export type WhatsAppStrategy = 'none' | 'business-api' | 'web-bridge';

export interface WhatsAppStatus {
  configured: boolean;
  /** Whether the chosen strategy is actually reachable right now. */
  connected: boolean;
  strategy: WhatsAppStrategy;
  /** Whether this strategy can answer questions about PAST conversations. */
  canReadHistory: boolean;
  /** Plain-language explanation, shown in the UI as-is. */
  detail: string;
  bridge_url?: string | null;
  last_synced_at?: string | null;
  message_count?: number;
}

export function currentStrategy(): WhatsAppStrategy {
  const explicit = (process.env.WHATSAPP_STRATEGY ?? '').trim().toLowerCase();
  if (explicit === 'business-api' || explicit === 'web-bridge' || explicit === 'none') {
    return explicit as WhatsAppStrategy;
  }
  // Infer from whatever credentials exist, so setting a single variable is
  // enough and the strategy cannot silently disagree with the configuration.
  if (process.env.WHATSAPP_BRIDGE_URL) return 'web-bridge';
  if (process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID) return 'business-api';
  return 'none';
}

/**
 * The bridge this workspace is allowed to read.
 *
 * A bridge process is logged into one phone, so the URL is per workspace:
 * resolution is workspace setting first, then the environment default (which
 * keeps a single-user install working with one env var). Reading another
 * workspace's bridge would mean reading another person's WhatsApp.
 */
export async function bridgeUrlFor(tenantId: string): Promise<string> {
  const r = await queryAs<{ whatsapp_bridge_url: string | null }>(
    tenantId,
    'SELECT whatsapp_bridge_url FROM tenants WHERE id = $1',
    [tenantId],
  ).catch(() => ({ rows: [{ whatsapp_bridge_url: null }] }));
  const own = (r.rows[0]?.whatsapp_bridge_url ?? '').trim();
  const fallback = (process.env.WHATSAPP_BRIDGE_URL ?? '').trim();
  return (own || fallback).replace(/\/+$/, '');
}

export async function whatsappStatus(tenantId: string): Promise<WhatsAppStatus> {
  const ownBridge = await bridgeUrlFor(tenantId);
  const strategy = ownBridge ? 'web-bridge' : currentStrategy();
  const counts = await queryAs<{ messages: number; last_at: string | null }>(
    tenantId,
    `SELECT count(*)::int AS messages, max(occurred_at) AS last_at
       FROM messages WHERE tenant_id = $1 AND connector = 'whatsapp'`,
    [tenantId],
  ).catch(() => ({ rows: [{ messages: 0, last_at: null }] }));
  const message_count = counts.rows[0]?.messages ?? 0;
  const last_synced_at = counts.rows[0]?.last_at ?? null;

  const base = { message_count, last_synced_at };
  switch (strategy) {
    case 'web-bridge': {
      const bridgeUrl = ownBridge;
      const bridge = await probeBridge(bridgeUrl);
      if (bridge === 'down') {
        // The session depends on something that is not answering. Saying
        // "connected" here would be a claim we cannot back up.
        return {
          ...base, configured: true, connected: false, strategy, canReadHistory: true,
          bridge_url: bridgeUrl || null,
          detail:
            'A WhatsApp Web bridge is configured but is not reachable right now, so no messages are '
            + 'being indexed. Start the bridge, then sync. Nothing is shown for WhatsApp until it answers.',
        };
      }
      if (bridge === 'unpaired') {
        // Running, but no device has been linked — zero messages can arrive.
        return {
          ...base, configured: true, connected: false, strategy, canReadHistory: true,
          bridge_url: bridgeUrl || null,
          detail:
            'The WhatsApp bridge is running but no phone is linked to it yet, so nothing is being '
            + 'indexed. Open the bridge and scan the pairing code with WhatsApp → Linked devices.',
        };
      }
      return {
        ...base, configured: true, connected: true, strategy, canReadHistory: true,
        bridge_url: bridgeUrl,
        detail:
          'Connected through a WhatsApp Web bridge. Real-time, and includes existing conversations. '
          + 'This session depends on WhatsApp Web staying compatible, so it can need reconnecting.',
      };
    }
    case 'business-api':
      return {
        ...base, configured: true, connected: true, strategy, canReadHistory: false,
        detail:
          'Connected through the official WhatsApp Business API. Stable and supported, but it only sees '
          + 'messages sent to the business number — existing personal conversations and history cannot be read.',
      };
    default:
      return {
        ...base, configured: false, connected: false, strategy: 'none', canReadHistory: false,
        detail:
          'Not connected yet. WhatsApp offers no supported way to read a personal account, so this needs a '
          + 'decision: the official Business API (stable, but no past conversations) or a WhatsApp Web bridge '
          + '(real-time with real history, but it can break and carries account risk).',
      };
  }
}

/** The bridge's real state: not reachable, running but never paired, or paired. */
async function probeBridge(baseUrl: string): Promise<'paired' | 'unpaired' | 'down'> {
  if (!baseUrl) return 'down';
  try {
    const res = await fetch(baseUrl + '/health', { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return 'down';
    // A bridge that answers but has never been paired is reachable, not
    // connected. Reading only the status code reports a live session that
    // cannot deliver a single message.
    const body = (await res.json()) as { connected?: boolean };
    return body?.connected === true ? 'paired' : 'unpaired';
  } catch {
    return 'down';
  }
}

/** Resolve who owns these messages, for the permission row written per message. */
async function ownerForTenant(tenantId: string): Promise<string | null> {
  const r = await queryAs<{ id: string }>(
    tenantId,
    `SELECT u.id::text
       FROM users u
       JOIN connector_accounts a ON a.tenant_id = u.tenant_id
      WHERE a.connector = 'whatsapp' AND a.status = 'active'
        AND (u.email = a.email OR a.email IS NULL)
      ORDER BY (u.email = a.email) DESC NULLS LAST
      LIMIT 1`,
    [],
  ).catch(() => ({ rows: [] as { id: string }[] }));
  if (r.rows[0]) return r.rows[0].id;
  const fallback = await queryAs<{ id: string }>(
    tenantId, 'SELECT id::text FROM users WHERE tenant_id = $1 ORDER BY created_at LIMIT 1', [tenantId],
  ).catch(() => ({ rows: [] as { id: string }[] }));
  return fallback.rows[0]?.id ?? null;
}

/**
 * Pull what the bridge has buffered into the index.
 *
 * One implementation, called by both the Sync button and the background poll —
 * the moment the two diverge, "Sync now" and "realtime" start disagreeing about
 * what has been read.
 */
export async function syncWhatsApp(tenantId: string, ownerUserId?: string): Promise<{
  ok: boolean; indexed: number; fetched: number; error: string | null;
  reason?: string; remaining?: number; skipped?: number;
}> {
  const status = await whatsappStatus(tenantId);
  if (!status.configured || !status.connected) {
    return { ok: false, indexed: 0, fetched: 0, error: null, reason: status.detail };
  }

  // A messaging connector has to own a row here or its cursor has nowhere to
  // live: without one every poll re-reads the whole buffer, and a scheduled pass
  // that looks for "tenants with a whatsapp account" finds none and does nothing.
  // There are no tokens to store — this connector is not OAuth.
  await queryAs(
    tenantId,
    `INSERT INTO connector_accounts (tenant_id, connector, external_account_id, status, scopes)
     VALUES ($1, 'whatsapp', 'whatsapp-web', 'active', '{}')
     ON CONFLICT (tenant_id, connector, external_account_id)
     DO UPDATE SET status = 'active', updated_at = now()`,
    [tenantId],
  ).catch(() => undefined);

  const acct = await queryAs<{ cursor: string | null }>(
    tenantId,
    `SELECT cursor FROM connector_accounts
      WHERE tenant_id = $1 AND connector = 'whatsapp' AND status = 'active' ORDER BY id LIMIT 1`,
    [tenantId],
  ).catch(() => ({ rows: [{ cursor: null }] }));
  const cursor = acct.rows[0]?.cursor ?? null;

  const batch = await fetchWhatsAppSince(tenantId, cursor);
  const owner = ownerUserId ?? (await ownerForTenant(tenantId));
  if (!owner) return { ok: false, indexed: 0, fetched: 0, error: 'no owner resolved' };

  // A first pairing can pull tens of thousands of historical messages. Indexing
  // every one would add tens of thousands of documents to an index of ~1k on a
  // small machine — the search that already works would slow down or fall over.
  // So a huge initial backlog is trimmed to its most RECENT slice (what people
  // actually search), and the cursor is set past the rest. Steady-state syncs
  // after that only see new messages, so nothing normally gets skipped.
  const maxPerRun = Math.max(50, Number(process.env.WHATSAPP_MAX_PER_SYNC ?? 300) || 300);
  const maxBacklog = Math.max(500, Number(process.env.WHATSAPP_MAX_BACKLOG ?? 5000) || 5000);
  const firstSync = cursor === null || cursor === undefined;
  const huge = firstSync && batch.messages.length > maxBacklog;

  const slice = huge
    ? batch.messages.slice(-maxBacklog)          // newest end of the backlog
    : batch.messages.slice(0, maxPerRun);        // next chunk, in order
  const skipped = huge ? batch.messages.length - maxBacklog : 0;

  let indexed = 0;
  for (const m of slice) {
    const res = await recordMessage(tenantId, 'whatsapp', owner, m);
    if (res.status === 'indexed') indexed++;
  }

  // Advance by what was actually consumed, not to the bridge's head, or the
  // unprocessed remainder would be jumped over permanently. A trimmed backlog
  // jumps deliberately, because the older tail was skipped on purpose.
  const consumed = huge
    ? batch.messages.length
    : (firstSync ? slice.length : Number(cursor) + slice.length);
  if (slice.length > 0) {
    await queryAs(
      tenantId,
      `UPDATE connector_accounts SET cursor = $2, last_synced_at = now()
        WHERE tenant_id = $1 AND connector = 'whatsapp'`,
      [tenantId, String(consumed)],
    ).catch(() => undefined);
  }
  return {
    ok: true, indexed, fetched: batch.messages.length, error: batch.error ?? null,
    remaining: huge ? 0 : Math.max(0, batch.messages.length - slice.length),
    skipped,
  };
}

/** Messages waiting to be read, as coming from the platform. */
interface BridgeMessage {
  id: string;
  thread_id: string;
  thread_title?: string;
  direction?: string;
  sender_name?: string;
  sender_address?: string;
  occurred_at?: string;
  body?: string;
  has_attachments?: boolean;
  attachment_names?: string[];
}

/**
 * Fetch messages newer than the cursor.
 *
 * Returns an empty batch rather than throwing when unconfigured: the sync loop
 * runs on a timer, and an unconfigured connector is a normal state, not an
 * error worth logging every tick.
 */
export async function fetchWhatsAppSince(
  tenantId: string,
  cursor: string | null,
): Promise<{ messages: IncomingMessage[]; cursor: string | null; error?: string }> {
  const ownBridge = await bridgeUrlFor(tenantId);
  const strategy = ownBridge ? 'web-bridge' : currentStrategy();
  if (strategy === 'none') return { messages: [], cursor, error: 'not configured' };

  if (strategy === 'business-api') {
    // Inbound only, and only for the business number. Implemented as a clear
    // no-op rather than a half-working path: the honest answer here is that
    // history is unreachable through this API, not that it is temporarily empty.
    return {
      messages: [],
      cursor,
      error: 'official Business API is selected — it cannot read existing conversations',
    };
  }

  const base = await bridgeUrlFor(tenantId);
  if (!base) return { messages: [], cursor, error: 'WHATSAPP_BRIDGE_URL is not set' };

  try {
    const url = `${base}/messages${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 25_000);
    const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json' } });
    clearTimeout(t);
    if (!res.ok) return { messages: [], cursor, error: `bridge returned ${res.status}` };

    const body = (await res.json()) as { cursor?: string; messages?: BridgeMessage[] };
    const messages: IncomingMessage[] = (body.messages ?? [])
      .filter((m) => m.id && m.thread_id && (m.body ?? '').trim())
      .map((m) => ({
        externalId: m.id,
        externalThreadId: m.thread_id,
        threadTitle: m.thread_title,
        // Accept both spellings: a bridge is an external contract, and
        // 'outbound' silently degrading to 'in' makes every sent message look
        // received — the conversation then reads as if the other person wrote
        // your replies.
        direction: (m.direction === 'out' || m.direction === 'outbound') ? 'out' : 'in',
        senderName: m.sender_name,
        senderAddress: m.sender_address,
        recipients: [],
        occurredAt: m.occurred_at ? new Date(m.occurred_at) : new Date(),
        subject: m.thread_title,
        bodyText: m.body ?? '',
        hasAttachments: !!m.has_attachments,
        attachmentNames: m.attachment_names ?? [],
      }));

    return { messages, cursor: body.cursor ?? cursor };
  } catch (err) {
    return { messages: [], cursor, error: err instanceof Error ? err.message : String(err) };
  }
}
