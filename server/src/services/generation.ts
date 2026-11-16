/**
 * Document generation.
 *
 * The assistant could previously only read. This makes it able to produce:
 * a real file is written to disk and then ingested through the same pipeline
 * every other source uses, so a generated document is immediately searchable,
 * carries metadata, gets a department and is subject to the same ACL as
 * everything else. It is a first-class document, not an attachment to a chat.
 *
 * The .docx and .xlsx writers build the minimum valid OOXML package with
 * adm-zip (already a dependency) rather than adding a document library. The
 * output opens in Word, WPS and LibreOffice; it does not attempt styling,
 * because a document the user will edit should start plain.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { queryAs } from '../db.js';
import { ingestDocument } from './ingest.js';

export type GenFormat = 'docx' | 'xlsx' | 'csv' | 'md' | 'txt' | 'html';

/** Where generated documents land before being indexed. */
export function outputDir(): string {
  return process.env.GENERATED_DIR ?? path.join(os.homedir(), 'Downloads', 'SearchInk Generated');
}

const MIME: Record<GenFormat, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  md: 'text/markdown',
  txt: 'text/plain',
  html: 'text/html',
};

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/** A minimal but valid .docx: one paragraph per input line. */
function buildDocx(title: string, lines: string[]): Buffer {
  const paras = [
    `<w:p><w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr><w:t xml:space="preserve">${xmlEscape(title)}</w:t></w:r></w:p>`,
    ...lines.map((l) => {
      const t = l.trim();
      if (!t) return '<w:p/>';
      // "## " becomes a bold heading; everything else is body text.
      if (t.startsWith('## ')) {
        return `<w:p><w:r><w:rPr><w:b/><w:sz w:val="26"/></w:rPr><w:t xml:space="preserve">${xmlEscape(t.slice(3))}</w:t></w:r></w:p>`;
      }
      if (t.startsWith('- ') || t.startsWith('* ')) {
        return `<w:p><w:pPr><w:ind w:left="360"/></w:pPr><w:r><w:t xml:space="preserve">\u2022 ${xmlEscape(t.slice(2))}</w:t></w:r></w:p>`;
      }
      return `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(t)}</w:t></w:r></w:p>`;
    }),
  ].join('');

  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '</Types>', 'utf8'));
  zip.addFile('_rels/.rels', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '</Relationships>', 'utf8'));
  zip.addFile('word/document.xml', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + `<w:body>${paras}<w:sectPr/></w:body></w:document>`, 'utf8'));
  return zip.toBuffer();
}

/** A minimal but valid .xlsx using inline strings (no shared-string table). */
function buildXlsx(title: string, rows: string[][]): Buffer {
  const colName = (i: number) => {
    let s = '';
    let n = i + 1;
    while (n > 0) {
      const r = (n - 1) % 26;
      s = String.fromCharCode(65 + r) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  };

  const sheetRows = rows.map((row, ri) => {
    const cells = row.map((val, ci) => {
      const ref = `${colName(ci)}${ri + 1}`;
      const numeric = val !== '' && /^-?\d+(\.\d+)?$/.test(val.trim());
      if (numeric) return `<c r="${ref}"><v>${val.trim()}</v></c>`;
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(String(val))}</t></is></c>`;
    }).join('');
    return `<row r="${ri + 1}">${cells}</row>`;
  }).join('');

  const zip = new AdmZip();
  zip.addFile('[Content_Types].xml', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
    + '</Types>', 'utf8'));
  zip.addFile('_rels/.rels', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>', 'utf8'));
  zip.addFile('xl/workbook.xml', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<sheets><sheet name="${xmlEscape(title).slice(0, 28)}" sheetId="1" r:id="rId1"/></sheets></workbook>`, 'utf8'));
  zip.addFile('xl/_rels/workbook.xml.rels', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    + '</Relationships>', 'utf8'));
  zip.addFile('xl/worksheets/sheet1.xml', Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + `<sheetData>${sheetRows}</sheetData></worksheet>`, 'utf8'));
  return zip.toBuffer();
}

/** Turn markdown-ish text into the rows an .xlsx or .csv should hold. */
function textToRows(text: string): string[][] {
  const rows: string[][] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || /^\|?\s*-{2,}/.test(line)) continue;
    if (line.includes('|')) {
      rows.push(line.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
    } else if (line.startsWith('- ') || line.startsWith('* ')) {
      rows.push(['', line.slice(2)]);
    } else {
      rows.push([line]);
    }
  }
  return rows.length ? rows : [['(empty)']];
}

function safeName(title: string, ext: string): string {
  const base = title.replace(/[^\w\s.\-()]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Document';
  return `${base}.${ext}`;
}

export interface GeneratedResult {
  ok: boolean;
  title: string;
  format: GenFormat;
  file_path: string | null;
  bytes: number;
  document_id: string | null;
  searchable: boolean;
  error?: string;
}

/**
 * Write a document from text, index it, and record the generation.
 *
 * The file is written before ingestion and kept if ingestion fails, because a
 * generated document the user can open is more valuable than a clean database
 * row - the next scan picks it up.
 */
export async function generateDocument(input: {
  tenantId: string;
  userId: string;
  principals: string[];
  title: string;
  body: string;
  format?: GenFormat;
  prompt?: string;
}): Promise<GeneratedResult> {
  const format = input.format ?? 'docx';
  const title = (input.title || 'Generated Document').slice(0, 120);

  let content: Buffer;
  if (format === 'docx') {
    content = buildDocx(title, input.body.split('\n'));
  } else if (format === 'xlsx') {
    content = buildXlsx(title, textToRows(input.body));
  } else if (format === 'csv') {
    content = Buffer.from(textToRows(input.body)
      .map((r) => r.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(',')).join('\n'), 'utf8');
  } else if (format === 'html') {
    const body = input.body.split('\n').map((l) => (l.trim() ? `<p>${xmlEscape(l)}</p>` : '')).join('');
    content = Buffer.from(`<!doctype html><html><head><meta charset="utf-8"><title>${xmlEscape(title)}</title></head><body><h1>${xmlEscape(title)}</h1>${body}</body></html>`, 'utf8');
  } else {
    const header = format === 'md' ? `# ${title}\n\n` : `${title}\n\n`;
    content = Buffer.from(header + input.body, 'utf8');
  }

  const dir = outputDir();
  await fs.mkdir(dir, { recursive: true });
  const filePath = path.join(dir, safeName(title, format));
  await fs.writeFile(filePath, content);

  const revision = createHash('sha256').update(content).digest('hex').slice(0, 16);

  let documentId: string | null = null;
  let searchable = false;
  let error: string | undefined;

  try {
    const res = await ingestDocument(
      input.tenantId,
      'generated',
      {
        externalId: `generated/${path.basename(filePath)}`,
        revision,
        title,
        mimeType: MIME[format],
        path: `SearchInk Generated/${path.basename(filePath)}`,
        content,
        sourceUpdatedAt: new Date(),
        // No `text` given: the file goes through the normal extractor, which is
        // the same path every other document takes.
        principals: input.principals.length ? input.principals : [`user:${input.userId}`],
      },
      input.userId,
      { force: true },
    );
    documentId = res.documentId;
    searchable = res.status === 'indexed';
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  await queryAs(
    input.tenantId,
    `INSERT INTO generated_documents
       (tenant_id, document_id, prompt, title, format, bytes, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [input.tenantId, documentId, input.prompt ?? null, title, format, content.length, input.userId],
  );

  return {
    ok: true, title, format, file_path: filePath, bytes: content.length,
    document_id: documentId, searchable, error,
  };
}

/** What has been generated so far, newest first. */
export async function generatedList(tenantId: string, limit = 30) {
  const res = await queryAs<{
    id: string; title: string; format: string; bytes: number; created_at: string;
    document_id: string | null; indexed: boolean | null;
  }>(
    tenantId,
    `SELECT g.id, g.title, g.format, g.bytes, g.created_at, g.document_id,
            (d.status = 'indexed') AS indexed
       FROM generated_documents g
       LEFT JOIN documents d ON d.id = g.document_id AND d.tenant_id = g.tenant_id
      WHERE g.tenant_id = $1
      ORDER BY g.created_at DESC
      LIMIT $2`,
    [tenantId, limit],
  );
  return res.rows.map((r) => ({
    id: r.id, title: r.title, format: r.format, bytes: Number(r.bytes),
    created_at: r.created_at, document_id: r.document_id, indexed: !!r.indexed,
  }));
}
