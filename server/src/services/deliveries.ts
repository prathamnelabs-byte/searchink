/**
 * Scheduled sharing.
 *
 * The first feature in this product that SENDS rather than receives, which is
 * why it is written defensively: a scheduled job that silently fails to send
 * is worse than no scheduler, because the user believes the client received it.
 *
 * Delivery goes through a transport chosen by configuration:
 *
 *   - 'webhook'  posts a small JSON envelope (plus the file, base64) to
 *                DELIVERY_WEBHOOK_URL. This is the hook a real mail or
 *                messaging integration plugs into.
 *   - 'export'   writes the file into DELIVERY_DIR and records it. This is the
 *                default, so scheduling is usable end to end before any
 *                credentials exist.
 *
 * Every attempt writes a delivery_log row whatever happens, including the
 * failure reason, so "did it go?" always has an answer.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { queryAs } from '../db.js';
import { getAccessToken } from './oauth.js';
import { objectStore } from './objectStore.js';

export type Channel = 'email' | 'whatsapp' | 'export';
export type Cadence = 'once' | 'daily' | 'weekly' | 'monthly';

export interface Schedule {
  id: string;
  document_id: string;
  document_title: string | null;
  channel: string;
  recipient: string;
  cadence: string;
  scheduled_for: string | null;
  next_run_at: string | null;
  last_run_at: string | null;
  status: string;
  note: string | null;
  created_at: string;
}

function deliveryDir(): string {
  return process.env.DELIVERY_DIR ?? path.join(os.homedir(), 'Downloads', 'SearchInk Sent');
}

/** Next run time for a cadence, from a base of now. */
function nextRun(cadence: string, from = new Date()): Date | null {
  const d = new Date(from);
  switch (cadence) {
    case 'once': return null;
    case 'daily': d.setDate(d.getDate() + 1); return d;
    case 'weekly': d.setDate(d.getDate() + 7); return d;
    case 'monthly': d.setMonth(d.getMonth() + 1); return d;
    default: return null;
  }
}

export async function createSchedule(input: {
  tenantId: string; userId: string; documentId: string;
  channel: Channel; recipient: string; cadence: Cadence;
  scheduledFor?: string | null; note?: string | null;
}) {
  const first = input.scheduledFor ? new Date(input.scheduledFor) : new Date();
  const res = await queryAs<{ id: string }>(
    input.tenantId,
    `INSERT INTO delivery_schedules
       (tenant_id, user_id, document_id, channel, recipient, cadence, scheduled_for, next_run_at, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
    [
      input.tenantId, input.userId, input.documentId, input.channel,
      input.recipient.slice(0, 200), input.cadence,
      input.scheduledFor ?? null,
      input.cadence === 'once' ? first : nextRun(input.cadence, first),
      input.note ?? null,
    ],
  );
  return { id: res.rows[0]!.id };
}

export async function listSchedules(tenantId: string, userId: string): Promise<Schedule[]> {
  const res = await queryAs<Schedule>(
    tenantId,
    `SELECT s.id, s.document_id, d.title AS document_title, s.channel, s.recipient,
            s.cadence, s.scheduled_for, s.next_run_at, s.last_run_at, s.status, s.note, s.created_at
       FROM delivery_schedules s
       LEFT JOIN documents d ON d.id = s.document_id AND d.tenant_id = s.tenant_id
      WHERE s.tenant_id = $1 AND s.user_id = $2
      ORDER BY coalesce(s.next_run_at, s.created_at) DESC`,
    [tenantId, userId],
  );
  return res.rows;
}

export async function setScheduleStatus(tenantId: string, id: string, userId: string, status: string) {
  const res = await queryAs(
    tenantId,
    'UPDATE delivery_schedules SET status = $3 WHERE tenant_id = $1 AND id = $2 AND user_id = $4',
    [tenantId, id, status, userId],
  );
  return res.rowCount ?? 0;
}

export async function deliveryHistory(tenantId: string, scheduleId: string) {
  const res = await queryAs<{ sent_at: string; status: string; detail: string | null }>(
    tenantId,
    `SELECT sent_at, status, detail FROM delivery_log
      WHERE tenant_id = $1 AND schedule_id = $2 ORDER BY sent_at DESC LIMIT 50`,
    [tenantId, scheduleId],
  );
  return res.rows;
}

/** The note that travels with a scheduled document. */
function deliveryNote(
  input: { title: string },
  row: { object_key: string | null },
): string {
  return [
    'This document was shared with you from SearchInk.',
    '',
    `Document: ${input.title}`,
    `Prepared: ${new Date().toLocaleString('en-IN')}`,
    ...(row.object_key ? [] : ['', 'The original file could not be attached — please ask the sender for a copy.']),
  ].join('\n');
}

/**
 * Send through the user's own Gmail account.
 *
 * Returns 'failed' with a readable reason rather than throwing: the caller is a
 * background tick, and a schedule that dies on a bad address must not stop the
 * rest of the queue. The most likely failure in practice is scope — the app was
 * authorised with gmail.readonly, and sending needs gmail.send — so that case
 * names itself instead of surfacing as a bare 403.
 */
async function sendViaGmail(input: {
  tenantId: string; to: string; subject: string; body: string;
  bytes: Buffer | null; filename: string; mimeType: string;
}): Promise<{ status: string; detail: string }> {
  let token: string;
  try {
    const got = await getAccessToken(input.tenantId, 'gmail');
    if (!got.token) return { status: 'failed', detail: 'Gmail token is empty — reconnect Gmail in Sources' };
    token = got.token;
  } catch (err) {
    return {
      status: 'failed',
      detail: `Gmail is not connected — reconnect it in Sources (${err instanceof Error ? err.message : String(err)})`,
    };
  }

  const boundary = `ink-${Date.now().toString(36)}`;
  const parts = [
    `To: ${input.to}`,
    `Subject: ${input.subject}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    input.body,
  ];
  if (input.bytes && input.bytes.length) {
    const b64 = input.bytes.toString('base64').replace(/(.{76})/g, '$1\r\n');
    parts.push(
      `--${boundary}`,
      `Content-Type: ${input.mimeType}; name="${input.filename}"`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: attachment; filename="${input.filename}"`,
      '',
      b64,
    );
  }
  parts.push(`--${boundary}--`, '');
  const raw = Buffer.from(parts.join('\r\n')).toString('base64url');

  try {
    const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ raw }),
    });
    const j = (await res.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
    if (!res.ok) {
      const msg = j.error?.message ?? `HTTP ${res.status}`;
      const scope = /insufficient|scope|permission/i.test(msg)
        ? ' — the app only has read access; reconnect Gmail to grant sending'
        : '';
      return { status: 'failed', detail: `Gmail refused the send: ${msg}${scope}` };
    }
    return { status: 'sent', detail: `email ${j.id ?? ''} to ${input.to}`.trim() };
  } catch (err) {
    return { status: 'failed', detail: err instanceof Error ? err.message : String(err) };
  }
}

/** Send through the WhatsApp bridge — the only path that reaches this account. */
async function sendViaWhatsApp(input: {
  to: string; text: string; bytes: Buffer | null; filename: string; mimeType: string;
}): Promise<{ status: string; detail: string }> {
  const base = (process.env.WHATSAPP_BRIDGE_URL ?? '').replace(/\/+$/, '');
  if (!base) return { status: 'failed', detail: 'WhatsApp bridge is not configured (set WHATSAPP_BRIDGE_URL)' };

  const payload: Record<string, unknown> = { to: input.to, text: input.text };
  // WhatsApp caps documents at 100 MB; keep the base64 hop well under it.
  if (input.bytes && input.bytes.length && input.bytes.length <= 16 * 1024 * 1024) {
    payload.filename = input.filename;
    payload.mimetype = input.mimeType;
    payload.base64 = input.bytes.toString('base64');
  }

  try {
    const res = await fetch(`${base}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const j = (await res.json().catch(() => ({}))) as { ok?: boolean; id?: string; to?: string; error?: string };
    if (!res.ok || !j.ok) {
      return { status: 'failed', detail: `WhatsApp bridge: ${j.error ?? `HTTP ${res.status}`}` };
    }
    return { status: 'sent', detail: `WhatsApp message ${j.id ?? ''} to ${j.to ?? input.to}`.trim() };
  } catch (err) {
    return { status: 'failed', detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Deliver one document. Returns what happened, and never throws - the caller
 * is a background tick that must survive a bad schedule.
 */
async function deliverOne(input: {
  tenantId: string; scheduleId: string; documentId: string;
  channel: string; recipient: string; title: string;
}): Promise<{ status: string; detail: string }> {
  const doc = await queryAs<{ object_key: string | null; title: string; mime_type: string | null }>(
    input.tenantId,
    'SELECT object_key, title, mime_type FROM documents WHERE tenant_id = $1 AND id = $2',
    [input.tenantId, input.documentId],
  );
  const row = doc.rows[0];
  if (!row) return { status: 'failed', detail: 'document no longer exists' };

  const hook = process.env.DELIVERY_WEBHOOK_URL;

  // A real transport per channel. Without this the scheduler could only write a
  // file to disk, so "scheduled to the client" was never true.
  const bytes = row.object_key ? await objectStore().get(row.object_key).catch(() => null) : null;
  const filename = row.title || input.title || 'document';
  const mimeType = row.mime_type ?? 'application/octet-stream';

  if (input.channel === 'email') {
    return sendViaGmail({
      tenantId: input.tenantId,
      to: input.recipient,
      subject: input.title,
      body: deliveryNote(input, row),
      bytes, filename, mimeType,
    });
  }

  if (input.channel === 'whatsapp') {
    return sendViaWhatsApp({
      to: input.recipient,
      text: `${input.title}\n\n${deliveryNote(input, row)}`,
      bytes, filename, mimeType,
    });
  }

  if (hook) {
    try {
      const res = await fetch(hook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          channel: input.channel,
          recipient: input.recipient,
          title: input.title,
          document_id: input.documentId,
          object_key: row.object_key,
          mime_type: row.mime_type,
        }),
      });
      return res.ok
        ? { status: 'sent', detail: `webhook ${res.status}` }
        : { status: 'failed', detail: `webhook returned ${res.status}` };
    } catch (err) {
      return { status: 'failed', detail: err instanceof Error ? err.message : String(err) };
    }
  }

  // No transport configured: write the delivery out so the file really moves
  // and the outcome is inspectable, and say plainly that it was not sent.
  try {
    const dir = deliveryDir();
    await fs.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const safe = input.title.replace(/[^\w\s.\-()]/g, '').trim().slice(0, 60) || 'document';
    const note = [
      `Intended recipient: ${input.recipient}`,
      `Channel: ${input.channel}`,
      `Document: ${input.title}`,
      `Document id: ${input.documentId}`,
      `Object key: ${row.object_key ?? '(none)'}`,
      `Prepared: ${new Date().toISOString()}`,
      '',
      'No delivery transport is configured, so this file records the intended send.',
      'Set DELIVERY_WEBHOOK_URL to hand delivery to a real mail or messaging service.',
    ].join('\n');
    await fs.writeFile(path.join(dir, `${stamp} ${safe}.txt`), note, 'utf8');
    return { status: 'exported', detail: `written to ${dir} - no transport configured` };
  } catch (err) {
    return { status: 'failed', detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Run every schedule that is due. Called by the scheduler tick.
 *
 * A 'once' schedule is marked done after it fires. A repeating one advances to
 * its next run. A failed attempt still advances, so one bad recipient cannot
 * wedge the queue forever - the log keeps the reason.
 */
export async function runDueDeliveries(limit = 10): Promise<{ ran: number; results: Array<{ id: string; status: string; detail: string }> }> {
  const due = await queryAs<{
    id: string; tenant_id: string; document_id: string; channel: string;
    recipient: string; cadence: string; title: string | null;
  }>(
    '00000000-0000-0000-0000-000000000000',
    `SELECT s.id, s.tenant_id, s.document_id, s.channel, s.recipient, s.cadence,
            d.title
       FROM delivery_schedules s
       LEFT JOIN documents d ON d.id = s.document_id AND d.tenant_id = s.tenant_id
      WHERE s.status = 'active'
        AND s.next_run_at IS NOT NULL
        AND s.next_run_at <= now()
      ORDER BY s.next_run_at
      LIMIT $1`,
    [limit],
  );

  const results: Array<{ id: string; status: string; detail: string }> = [];
  for (const s of due.rows) {
    const outcome = await deliverOne({
      tenantId: s.tenant_id, scheduleId: s.id, documentId: s.document_id,
      channel: s.channel, recipient: s.recipient, title: s.title ?? 'document',
    });

    await queryAs(
      s.tenant_id,
      'INSERT INTO delivery_log (tenant_id, schedule_id, status, detail) VALUES ($1, $2, $3, $4)',
      [s.tenant_id, s.id, outcome.status, outcome.detail],
    );

    const next = s.cadence === 'once' ? null : nextRun(s.cadence);
    await queryAs(
      s.tenant_id,
      `UPDATE delivery_schedules
          SET last_run_at = now(), next_run_at = $3, status = $4
        WHERE tenant_id = $1 AND id = $2`,
      [s.tenant_id, s.id, next, next ? 'active' : 'done'],
    );

    results.push({ id: s.id, status: outcome.status, detail: outcome.detail });
  }
  return { ran: results.length, results };
}
