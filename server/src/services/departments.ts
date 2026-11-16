/**
 * Departments: which part of the business a document belongs to.
 *
 * Three sources, in this order, and the one that decided is remembered:
 *
 *   folder    — the directory it lives in is named after a department
 *               (Sales/quote.pdf). This is the user's own organisation, so it
 *               always wins over anything inferred.
 *   inferred  — read from the document's own title and first text. Used for the
 *               195 documents that sit at the root of a connected folder and
 *               therefore have no folder to take a name from.
 *   manual    — a person chose it in the UI. Only a person may change this one:
 *               re-inference must never undo a human decision.
 *
 * Inference is keyword scoring, not a model call: it is instant, offline,
 * explainable, and identical every time. The model is only reached when scoring
 * finds nothing, and only to propose - the proposal is still labelled inferred.
 */
import { queryAs } from '../db.js';

export type DepartmentSource = 'folder' | 'inferred' | 'manual' | 'system';

const OTHER = 'Other';

interface Rule {
  name: string;
  patterns: RegExp[];
}

/** Order matters only as a tie-break; scoring decides the winner. */
const RULES: Rule[] = [
  {
    name: 'Sales',
    patterns: [
      /quote|quotation|sales|customer|client|prospect|lead time|deal|opportunity|rfq|tender|pricing|price list|proposal|crm/i,
      /\brevenue\b|target|pipeline|follow[- ]?up|\bdemo\b|\bpitch\b|\border(s)?\b/i,
    ],
  },
  {
    name: 'Operations',
    patterns: [
      /vendor|supplier|escalation|sla|runbook|onboard|procurement|purchase order|logistics|inventory|fulfil|dispatch|checklist|ops/i,
      /handover|shift|capacity|downtime|maintenance|workflow/i,
    ],
  },
  {
    name: 'HR',
    patterns: [
      /internship|intern |training|hiring|recruit|candidate|curriculum|appraisal|attendance|leave policy/i,
      /\bhr\b|human resource|\bresume\b|\bcv\b|induction|\bemployee/i,
    ],
  },
  {
    name: 'Engineering',
    patterns: [
      /\bcode\b|\bapi\b|architect|database|\bschema\b|\bdeploy|\bserver|\bbackend\b|\bfrontend\b|\bsdk\b|repository|\breadme\b|changelog|\.py$|\.ts$|\.js$|\.tsx$|\.sql$/i,
      /\bui\/?ux\b|component|\bbuild(s|ing)?\b|compiler|firmware|\barduino\b|circuit|datasheet|\bspec(ification)?s?\b|\btypescript\b|\bpython\b|\bsql\b|\bendpoint|\bdebug|unit test/i,
    ],
  },
  {
    name: 'Finance',
    patterns: [
      /budget|expense|billing|tax|gst|payroll|salary|profit|loss|balance sheet|accounting|reconciliation|cost cent/i,
      /\binvoice|\bpayment|refund|\bledger|\bbilling\b/i,
    ],
  },
  {
    name: 'Marketing',
    patterns: [/marketing|campaign|brand|seo|social media|newsletter|advert|poster|brochure|content calendar/i],
  },
];

export function slugify(name: string): string {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Which department a path implies: its first folder, if it names one. */
export function folderDepartment(path: string | null | undefined): string | null {
  if (!path) return null;
  const seg = path.split('/')[0] ?? '';
  if (!seg || !path.includes('/')) return null;          // root file: no folder to speak of
  const wanted = seg.toLowerCase().trim();
  if (RULES.some((r) => slugify(r.name) === slugify(wanted))) return seg.trim();
  if (slugify(wanted) === slugify(OTHER)) return OTHER;
  return null;                                            // a folder, but not a department name
}

/** Score the document's own words. Returns null when nothing matches. */
export function inferDepartment(title: string, text: string): string | null {
  const haystack = `${title}\n${(text ?? '').slice(0, 4000)}`;
  let best: { name: string; score: number } | null = null;
  for (const rule of RULES) {
    let score = 0;
    for (const p of rule.patterns) {
      const m = haystack.match(new RegExp(p.source, 'gi'));
      score += m ? Math.min(m.length, 3) : 0;
    }
    if (score > 0 && (!best || score > best.score)) best = { name: rule.name, score };
  }
  return best ? best.name : null;
}

export interface DepartmentRow {
  id: string;
  name: string;
  slug: string;
  source: DepartmentSource;
}

export async function ensureDepartment(tenantId: string, name: string, source: DepartmentSource): Promise<DepartmentRow> {
  const clean = name.trim();
  const slug = slugify(clean);
  const rows = await queryAs<{ id: string; name: string; slug: string; source: DepartmentSource }>(
    tenantId,
    `INSERT INTO departments (tenant_id, name, slug, source)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, slug)
       DO UPDATE SET updated_at = now()
       RETURNING id, name, slug, source`,
    [tenantId, clean, slug, source],
  );
  return rows.rows[0] as DepartmentRow;
}

/** Point a document at a department, unless a person has already decided. */
export async function setDepartment(
  tenantId: string,
  documentId: string,
  name: string,
  setBy: DepartmentSource,
): Promise<void> {
  const dept = await ensureDepartment(tenantId, name, setBy);
  await queryAs(
    tenantId,
    `UPDATE documents
        SET department_id = $1, department_set_by = $2, updated_at = now()
      WHERE id = $3 AND tenant_id = $4
        AND (department_set_by IS NULL OR department_set_by <> 'manual')`,
    [dept.id, setBy, documentId, tenantId],
  );
}

/**
 * Classify one document from what it is: folder first, then its own words.
 * Called at ingest time, so a new file is categorised as it appears.
 */
export async function classifyAndApply(input: {
  tenantId: string;
  documentId: string;
  title: string;
  path: string | null;
  text?: string;
}): Promise<{ name: string; source: DepartmentSource } | null> {
  const folder = folderDepartment(input.path);
  const inferred = folder ? null : inferDepartment(input.title, input.text ?? '');
  const name = folder ?? inferred ?? OTHER;
  const source: DepartmentSource = folder ? 'folder' : inferred ? 'inferred' : 'system';
  await setDepartment(input.tenantId, input.documentId, name, source);
  return { name, source };
}

export interface BackfillResult {
  total: number;
  byFolder: number;
  byContent: number;
  other: number;
  manualKept: number;
  departments: number;
}

/**
 * Classify everything already indexed. Skips documents a person decided about,
 * and keeps a folder name over any inference.
 */
export async function backfillDepartments(tenantId: string): Promise<BackfillResult> {
  const docs = await queryAs<{ id: string; title: string; path: string | null; set_by: string | null; snippet: string | null }>(
    tenantId,
    `SELECT d.id::text AS id, d.title, d.path, d.department_set_by AS set_by,
            (SELECT left(string_agg(c.text, ' '), 4000) FROM chunks c WHERE c.document_id = d.id) AS snippet
       FROM documents d
      WHERE d.tenant_id = $1 AND d.status = 'indexed'
        AND (d.department_set_by IS NULL OR d.department_set_by <> 'manual')`,
    [tenantId],
  );

  const manual = await queryAs<{ n: number }>(
    tenantId,
    `SELECT count(*)::int AS n FROM documents
      WHERE tenant_id = $1 AND status = 'indexed' AND department_set_by = 'manual'`,
    [tenantId],
  );
  const result: BackfillResult = {
    total: docs.rows.length, byFolder: 0, byContent: 0, other: 0,
    manualKept: manual.rows[0]?.n ?? 0, departments: 0,
  };
  for (const d of docs.rows) {
    const folder = folderDepartment(d.path);
    const inferred = folder ? null : inferDepartment(d.title, d.snippet ?? '');
    const name = folder ?? inferred ?? OTHER;
    const source: DepartmentSource = folder ? 'folder' : inferred ? 'inferred' : 'system';
    await setDepartment(tenantId, d.id, name, source);
    if (folder) result.byFolder++;
    else if (inferred) result.byContent++;
    else result.other++;
  }

  const depts = await queryAs<{ n: number }>(
    tenantId,
    `SELECT count(DISTINCT department_id)::int AS n FROM documents WHERE tenant_id = $1 AND department_id IS NOT NULL`,
    [tenantId],
  );
  result.departments = depts.rows[0]?.n ?? 0;
  return result;
}

export async function departmentsList(tenantId: string): Promise<{ name: string; slug: string; documents: number; source: DepartmentSource }[]> {
  const r = await queryAs<{ name: string; slug: string; source: DepartmentSource; n: number }>(
    tenantId,
    `SELECT dep.name, dep.slug, dep.source, count(*)::int AS n
       FROM documents d
       JOIN departments dep ON dep.id = d.department_id
      WHERE d.tenant_id = $1 AND d.status = 'indexed'
      GROUP BY dep.name, dep.slug, dep.source
      ORDER BY n DESC, dep.name ASC`,
    [tenantId],
  );
  return r.rows.map((x) => ({ name: x.name, slug: x.slug, documents: x.n, source: x.source }));
}

/** Every document in one department, grouped by the folder it lives in. */
export async function documentsInDepartment(
  tenantId: string,
  slug: string,
  opts: { limit?: number; offset?: number } = {},
): Promise<{ department: { name: string; slug: string } | null; total: number; groups: Array<{ folder: string; documents: Array<Record<string, unknown>> }> }> {
  const dept = await queryAs<{ name: string; slug: string }>(
    tenantId,
    `SELECT name, slug FROM departments WHERE tenant_id = $1 AND slug = $2`,
    [tenantId, slug],
  );
  if (!dept.rows.length) return { department: null, total: 0, groups: [] };

  const total = await queryAs<{ n: number }>(
    tenantId,
    `SELECT count(*)::int AS n FROM documents
      WHERE tenant_id = $1 AND department_id = (SELECT id FROM departments WHERE tenant_id = $1 AND slug = $2) AND status = 'indexed'`,
    [tenantId, slug],
  );

  const docs = await queryAs<{
    id: string; title: string; path: string | null; folder: string; connector: string;
    mime_type: string | null; updated_at: string | null; set_by: string | null;
  }>(
    tenantId,
    `SELECT d.id::text AS id, d.title, d.path, d.connector, d.mime_type,
            to_char(d.updated_at, 'YYYY-MM-DD') AS updated_at, d.department_set_by AS set_by,
            COALESCE(NULLIF(CASE WHEN position('/' in coalesce(d.path, '')) > 0
                            THEN regexp_replace(d.path, '/[^/]*$', '') END, ''), '(this folder)') AS folder
       FROM documents d
      WHERE d.tenant_id = $1 AND d.status = 'indexed'
        AND d.department_id = (SELECT id FROM departments WHERE tenant_id = $1 AND slug = $2)
      ORDER BY folder, d.title
      LIMIT $3 OFFSET $4`,
    [tenantId, slug, opts.limit ?? 200, opts.offset ?? 0],
  );

  const groups = new Map<string, Array<Record<string, unknown>>>();
  for (const d of docs.rows) {
    const key = d.folder;
    const list = groups.get(key) ?? [];
    list.push({
      document_id: d.id, title: d.title, connector: d.connector,
      mime_type: d.mime_type, modified_at: d.updated_at, set_by: d.set_by,
    });
    groups.set(key, list);
  }

  return {
    department: dept.rows[0] as { name: string; slug: string },
    total: total.rows[0]?.n ?? 0,
    groups: [...groups.entries()].map(([folder, documents]) => ({ folder, documents })),
  };
}

/** A person changing a document's department. Highest authority: nothing overwrites it. */
export async function setDepartmentManual(tenantId: string, documentId: string, name: string): Promise<{ department: string } | null> {
  const clean = name.trim();
  if (!clean) return null;
  const dept = await ensureDepartment(tenantId, clean, 'manual');
  const r = await queryAs(
    tenantId,
    `UPDATE documents SET department_id = $1, department_set_by = 'manual', updated_at = now()
      WHERE id = $2 AND tenant_id = $3`,
    [dept.id, documentId, tenantId],
  );
  return (r.rowCount ?? 0) > 0 ? { department: clean } : null;
}
