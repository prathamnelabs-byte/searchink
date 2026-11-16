/**
 * Audit writes (plan task 2.6).
 *
 * Done when: "a row appears per search with your user id and a query hash."
 *
 * The plan also asks for a write on document open. That call site lands with
 * task 3.3, which is the task that creates `GET /documents/:id` - there is no
 * document-open route in Phase 2 to hang it on. `recordDocumentOpen` is here
 * and ready for it.
 *
 * The query is stored as a SHA-256 hash, never as text. That is what the task
 * specifies, and it means the audit trail cannot itself become a copy of
 * everything the organisation searched for. The tradeoff is real: hashed
 * queries cannot be mined for relevance tuning, so if that is ever wanted it
 * needs a separate, explicitly consented decision rather than a quiet column
 * change here.
 */
import crypto from 'node:crypto';
import { queryAs } from '../db.js';

export type AuditAction = 'search' | 'document_open';

/** SHA-256 of the normalised query. Normalised so casing/spacing do not fragment the trail. */
export function hashQuery(q: string): string {
  const normalised = q.trim().toLowerCase().replace(/\s+/g, ' ');
  return crypto.createHash('sha256').update(normalised).digest('hex');
}

export interface AuditSearch {
  tenantId: string;
  userId: string;
  q: string;
  resultCount: number;
  refused: boolean;
}

export async function recordSearch(entry: AuditSearch): Promise<void> {
  await write({
    tenantId: entry.tenantId,
    userId: entry.userId,
    action: 'search',
    documentId: null,
    queryHash: hashQuery(entry.q),
    resultCount: entry.resultCount,
    refused: entry.refused,
  });
}

export interface AuditOpen {
  tenantId: string;
  userId: string;
  documentId: string;
}

/** Ready for task 3.3. */
export async function recordDocumentOpen(entry: AuditOpen): Promise<void> {
  await write({
    tenantId: entry.tenantId,
    userId: entry.userId,
    action: 'document_open',
    documentId: entry.documentId,
    queryHash: null,
    resultCount: null,
    refused: null,
  });
}

interface Row {
  tenantId: string;
  userId: string;
  action: AuditAction;
  documentId: string | null;
  queryHash: string | null;
  resultCount: number | null;
  refused: boolean | null;
}

/**
 * Best-effort by design, and the choice is deliberate rather than lazy.
 *
 * A search that fails because the audit insert failed is a search outage caused
 * by a logging table; an audit insert that fails because the search failed is a
 * gap in the trail. Both are bad, and they are not equally likely. So the write
 * is awaited (not fired-and-forgotten, which would lose entries on a fast
 * process exit) but a failure is logged loudly and the search still returns.
 *
 * For production this belongs on the pg-boss queue already in the stack, so the
 * write is durable rather than best-effort. Flagged as a Phase 7 hardening item.
 */
async function write(row: Row): Promise<void> {
  try {
    // Scoped to the tenant: audit_log is under row-level security (task 2.4),
    // and an un-scoped insert is rejected by the policy rather than stored.
    await queryAs(
      row.tenantId,
      `INSERT INTO audit_log
         (tenant_id, user_id, action, document_id, query_hash, result_count, refused)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        row.tenantId,
        row.userId,
        row.action,
        row.documentId,
        row.queryHash,
        row.resultCount,
        row.refused,
      ],
    );
  } catch (err) {
    // Loud, with the full entry, so it can be reconstructed from logs.
    console.error('[audit] write failed - entry follows', JSON.stringify(row), err);
  }
}
