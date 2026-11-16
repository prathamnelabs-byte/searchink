/**
 * Meeting notes.
 *
 * A meeting is represented as an ordinary indexed document plus a structured
 * record beside it. That ordering matters: the note itself stays searchable
 * through the normal pipeline, and this file only adds what a search cannot
 * express - who attended, what was decided, and what someone now owes.
 *
 * Extraction is done by the local model over the meeting's own indexed
 * passages. It is instructed to return nothing when the material has no
 * actions, because a false action item assigned to a colleague is worse than
 * no action item at all.
 */
import { queryAs } from '../db.js';
import { complete, llmStatus } from './llm.js';

export interface MeetingAction {
  id: string;
  text: string;
  owner: string | null;
  due_at: string | null;
  status: string;
}

export async function createMeeting(input: {
  tenantId: string; userId: string; title: string;
  occurredAt?: string | null; sourceDocumentId?: string | null;
  attendees?: string[]; summary?: string | null;
}) {
  const res = await queryAs<{ id: string }>(
    input.tenantId,
    `INSERT INTO meetings (tenant_id, title, occurred_at, source_document_id, attendees, summary, created_by)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) RETURNING id`,
    [
      input.tenantId, input.title.slice(0, 200), input.occurredAt ?? null,
      input.sourceDocumentId ?? null, JSON.stringify(input.attendees ?? []),
      input.summary ?? null, input.userId,
    ],
  );
  return { id: res.rows[0]!.id };
}

export async function listMeetings(tenantId: string, limit = 40) {
  const res = await queryAs<{
    id: string; title: string; occurred_at: string | null; summary: string | null;
    attendees: string[]; source_document_id: string | null; created_at: string;
    actions: string; open_actions: string;
  }>(
    tenantId,
    `SELECT m.id, m.title, m.occurred_at, m.summary, m.attendees, m.source_document_id, m.created_at,
            (SELECT count(*) FROM meeting_actions a
              WHERE a.meeting_id = m.id AND a.tenant_id = m.tenant_id) AS actions,
            (SELECT count(*) FROM meeting_actions a
              WHERE a.meeting_id = m.id AND a.tenant_id = m.tenant_id AND a.status = 'open') AS open_actions
       FROM meetings m
      WHERE m.tenant_id = $1
      ORDER BY coalesce(m.occurred_at, m.created_at) DESC
      LIMIT $2`,
    [tenantId, limit],
  );
  return res.rows.map((r) => ({
    id: r.id, title: r.title, occurred_at: r.occurred_at, summary: r.summary,
    attendees: r.attendees ?? [], source_document_id: r.source_document_id,
    created_at: r.created_at, actions: Number(r.actions), open_actions: Number(r.open_actions),
  }));
}

export async function getMeeting(tenantId: string, id: string) {
  const head = await queryAs<{
    id: string; title: string; occurred_at: string | null; summary: string | null;
    attendees: string[]; source_document_id: string | null; created_at: string;
  }>(
    tenantId,
    `SELECT id, title, occurred_at, summary, attendees, source_document_id, created_at
       FROM meetings WHERE tenant_id = $1 AND id = $2`,
    [tenantId, id],
  );
  const meeting = head.rows[0];
  if (!meeting) return null;

  const actions = await queryAs<MeetingAction>(
    tenantId,
    `SELECT id, text, owner, due_at, status FROM meeting_actions
      WHERE tenant_id = $1 AND meeting_id = $2
      ORDER BY coalesce(due_at, created_at), created_at`,
    [tenantId, id],
  );
  return { meeting, actions: actions.rows };
}

export async function setActionStatus(tenantId: string, actionId: string, status: string): Promise<number> {
  const res = await queryAs(
    tenantId,
    'UPDATE meeting_actions SET status = $3 WHERE tenant_id = $1 AND id = $2',
    [tenantId, actionId, status],
  );
  return res.rowCount ?? 0;
}

export async function addAction(tenantId: string, meetingId: string, text: string, owner?: string | null) {
  const res = await queryAs<{ id: string }>(
    tenantId,
    `INSERT INTO meeting_actions (tenant_id, meeting_id, text, owner)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [tenantId, meetingId, text.slice(0, 500), owner ?? null],
  );
  return { id: res.rows[0]!.id };
}

/** Every open action across all meetings - the "what do I owe" list. */
export async function openActions(tenantId: string) {
  const res = await queryAs<MeetingAction & { meeting_title: string; occurred_at: string | null }>(
    tenantId,
    `SELECT a.id, a.text, a.owner, a.due_at, a.status, m.title AS meeting_title, m.occurred_at
       FROM meeting_actions a JOIN meetings m ON m.id = a.meeting_id AND m.tenant_id = a.tenant_id
      WHERE a.tenant_id = $1 AND a.status = 'open'
      ORDER BY coalesce(a.due_at, a.created_at)`,
    [tenantId],
  );
  return res.rows;
}

/**
 * Read a meeting note's own passages and pull out a summary and any actions.
 *
 * Returns what it added. Called after the document exists, so a meeting can be
 * created first and enriched second - extraction failing never blocks capture.
 */
export async function extractFromDocument(tenantId: string, meetingId: string): Promise<{
  summary: string | null; actions_added: number; reason?: string;
}> {
  const meeting = await queryAs<{ source_document_id: string | null }>(
    tenantId,
    'SELECT source_document_id FROM meetings WHERE tenant_id = $1 AND id = $2',
    [tenantId, meetingId],
  );
  const docId = meeting.rows[0]?.source_document_id;
  if (!docId) return { summary: null, actions_added: 0, reason: 'meeting has no source document' };

  const chunks = await queryAs<{ text: string }>(
    tenantId,
    `SELECT text FROM chunks WHERE tenant_id = $1 AND document_id = $2
      ORDER BY ordinal LIMIT 20`,
    [tenantId, docId],
  );
  if (chunks.rows.length === 0) {
    return { summary: null, actions_added: 0, reason: 'document has no indexed text yet' };
  }

  if ((await llmStatus()).provider === 'none') {
    return { summary: null, actions_added: 0, reason: 'no language model configured' };
  }

  const body = chunks.rows.map((c) => c.text).join('\n').slice(0, 8000);
  const out = await complete({
    system:
      'You read a meeting record. Return STRICT JSON only, no prose, with this shape: '
      + '{"summary": "<2-3 sentences on what was discussed and decided>", '
      + '"actions": [{"text": "<the task>", "owner": "<name or empty>"}]}. '
      + 'Include only actions the record actually states. If it states none, return an empty actions array. '
      + 'Never invent an owner or a task.',
    user: body,
    maxTokens: 700,
    temperature: 0.1,
  });

  if (!out) return { summary: null, actions_added: 0, reason: 'model returned nothing' };

  let parsed: { summary?: string; actions?: Array<{ text?: string; owner?: string }> } = {};
  try {
    // Models wrap JSON in prose or fences; take the outermost object.
    const raw = out.text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    parsed = JSON.parse(start >= 0 && end > start ? raw.slice(start, end + 1) : raw);
  } catch {
    return { summary: null, actions_added: 0, reason: 'model did not return valid JSON' };
  }

  const summary = typeof parsed.summary === 'string' ? parsed.summary.slice(0, 2000) : null;
  if (summary) {
    await queryAs(tenantId, 'UPDATE meetings SET summary = $3 WHERE tenant_id = $1 AND id = $2',
      [tenantId, meetingId, summary]);
  }

  let added = 0;
  for (const a of parsed.actions ?? []) {
    const text = (a.text ?? '').trim();
    if (text.length < 4 || text.length > 400) continue;
    await addAction(tenantId, meetingId, text, (a.owner ?? '').trim() || null);
    added++;
  }

  return { summary, actions_added: added };
}
