/**
 * Task 3.2 - text extraction.
 *
 * Done when: "one real file of each type produces readable body text."
 *
 * These read the REAL fixture files produced by _make_fixtures.py (python-docx,
 * openpyxl, reportlab) rather than hand-built buffers - a fixture assembled by
 * the test would only prove the test's own assumptions, and would not catch
 * "this library writes a format we do not actually parse", which is exactly the
 * trap the .xlsx inlineStr case turned out to be.
 *
 * Each call passes the FILENAME. Bytes alone carry no type, and dispatching on
 * the extension is how ingest really calls this - passing a bare buffer would
 * test a call shape production never uses.
 */
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { extractText, mimeOf } from '../src/services/extract.js';

const WATCH = path.resolve(import.meta.dirname, '../.data/watch');

/** Read a fixture and extract it exactly as ingest does: by filename. */
async function extractFixture(rel: string): Promise<string | null> {
  const buf = await readFile(path.join(WATCH, rel));
  const name = path.basename(rel);
  return extractText(buf, mimeOf(name), name);
}

test('3.2  a real .docx produces readable body text', async () => {
  const text = await extractFixture('Operations/FY27/Vendor_Onboarding_Checklist.docx');
  assert.ok(text, 'extractText returned null');
  assert.ok(text.length > 200, `too short: ${text.length}`);
  assert.match(text, /Vendor Onboarding Checklist/);
  assert.match(text, /turnaround/i);
  // Paragraphs must survive: one blob with no breaks would chunk badly.
  assert.ok(text.split('\n').length > 5, 'paragraph structure was lost');
});

test('3.2  a real .xlsx produces readable body text', async () => {
  const text = await extractFixture('Sales/Pipeline_Quarter.xlsx');
  assert.ok(text, 'extractText returned null');
  assert.ok(text.length > 40, `too short: ${text.length}`);
  // Inline strings (openpyxl's format) must be parsed, not just shared strings.
  assert.match(text, /Qualification/);
  assert.match(text, /Negotiation/);
  // The second worksheet's prose must be captured too, not just sheet1.
  assert.match(text, /legal review/);
});

test('3.2  a real .pdf produces readable body text', async () => {
  const text = await extractFixture('Operations/FY27/Policy_Supplement.pdf');
  assert.ok(text, 'extractText returned null');
  assert.ok(text.length > 150, `too short: ${text.length}`);
  assert.match(text, /Procurement Policy Supplement/);
  assert.match(text, /5,00,000 INR/);
});

test('3.2  plain text and markdown still work', async () => {
  const src = '# Title\n\nBody copy here.\n';
  const md = await extractText(Buffer.from(src), 'text/markdown', 'notes.md');
  // Raw bytes in, raw text out - the trailing newline belongs to the file.
  assert.equal(md, src);
  const txt = await extractText(Buffer.from('hello'), 'text/plain', 'notes.txt');
  assert.equal(txt, 'hello');
  // Extension-only dispatch: no mime supplied, type inferred from the name.
  const byExt = await extractText(Buffer.from('hello'), undefined, 'notes.md');
  assert.equal(byExt, 'hello');
});

test('3.2  a binary file is refused, not stored as NUL-riddled garbage', async () => {
  const junk = Buffer.from([0x00, 0x01, 0x02, 0x00, 0x03, 0x00]);
  assert.equal(await extractText(junk, 'text/plain', 'fake.txt'), null);
  // No extractor for this type at all.
  assert.equal(await extractText(Buffer.from('MZ'), 'application/x-msdownload', 'setup.exe'), null);
  // And bytes with no name and no mime cannot be dispatched - refused, not guessed.
  assert.equal(await extractText(Buffer.from('anything')), null);
});

test('3.2  mimeOf resolves the extension types we extract', () => {
  assert.equal(mimeOf('report.pdf'), 'application/pdf');
  assert.equal(
    mimeOf('sheet.XLSX'),
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  );
  assert.equal(
    mimeOf('doc.docx'),
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  );
  assert.equal(mimeOf('README.md'), 'text/markdown');
  assert.equal(mimeOf('archive.zip'), undefined);
});
