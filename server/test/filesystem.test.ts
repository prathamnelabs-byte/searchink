/**
 * Task 0.11 verify: "a unit test returns exactly the expected files for a
 * fixture folder."
 *
 * The fixture is built in a temp directory at run time rather than committed,
 * so the test cannot drift from a stale checked-in folder.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { FilesystemAdapter } from '../src/services/adapters/filesystem.js';
import { chunkText } from '../src/services/chunk.js';

let root: string;

/** Exactly the files the fixture contains - this is the expected set. */
const EXPECTED = [
  'README.md',
  'Operations/FY27/Q3_RFQ_Review.md',
  'Operations/FY27/notes.txt',
  'Sales/pipeline.csv',
];

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ns-fs-'));
  const files: Record<string, string> = {
    'README.md': '# Nelabs Search\n\nA fixture folder for the adapter test.\n',
    'Operations/FY27/Q3_RFQ_Review.md':
      '# Q3 RFQ Operations Review\n\nMedian turnaround improved to 4.2 days.\n',
    'Operations/FY27/notes.txt': 'Scratch notes for the turnaround metric.\n',
    'Sales/pipeline.csv': 'deal,stage,value\nRFQ-2291,won,42000\n',
    // Must be ignored by the walker:
    '.hidden.md': 'dotfiles are skipped\n',
    '.git/config': 'nested dot-directories are skipped\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, body);
  }
});

after(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
});

describe('FilesystemAdapter (task 0.11)', () => {
  it('lists exactly the expected files, skipping dotfiles', async () => {
    const adapter = new FilesystemAdapter({ root });
    const changes = await adapter.listChanges(null);

    const got = changes.added.map((d) => d.path).sort();
    assert.deepEqual(got, [...EXPECTED].sort(), 'file set must match exactly');
    assert.equal(changes.added.length, EXPECTED.length);
  });

  it('gives every document a content-hash revision, not a timestamp', async () => {
    const adapter = new FilesystemAdapter({ root });
    const changes = await adapter.listChanges(null);
    for (const doc of changes.added) {
      assert.match(doc.revision, /^[0-9a-f]{64}$/, `${doc.path} revision must be a sha256`);
    }
  });

  it('assigns a MIME type per extension', async () => {
    const adapter = new FilesystemAdapter({ root });
    const changes = await adapter.listChanges(null);
    const byPath = Object.fromEntries(changes.added.map((d) => [d.path, d.mimeType]));
    assert.equal(byPath['README.md'], 'text/markdown');
    assert.equal(byPath['Operations/FY27/notes.txt'], 'text/plain');
    assert.equal(byPath['Sales/pipeline.csv'], 'text/csv');
  });

  it('returns the same revision when content is unchanged, and a new one when it changes', async () => {
    const adapter = new FilesystemAdapter({ root });
    const first = await adapter.fetch('README.md');
    assert.ok(first);
    const again = await adapter.fetch('README.md');
    assert.equal(first!.revision, again!.revision, 'unchanged content keeps its hash');

    await fs.writeFile(path.join(root, 'README.md'), '# Nelabs Search\n\nEdited.\n');
    const after = await adapter.fetch('README.md');
    assert.notEqual(first!.revision, after!.revision, 'edited content changes the hash');
    // restore for other tests
    await fs.writeFile(
      path.join(root, 'README.md'),
      '# Nelabs Search\n\nA fixture folder for the adapter test.\n',
    );
  });

  it('returns null for a missing file', async () => {
    const adapter = new FilesystemAdapter({ root });
    assert.equal(await adapter.fetch('does/not/exist.md'), null);
  });

  it('refuses to escape its root', async () => {
    const adapter = new FilesystemAdapter({ root });
    // A traversal must not read outside the watched folder.
    assert.equal(await adapter.fetch('../../../etc/hosts'), null);
  });
});

describe('chunkText (task 0.12)', () => {
  it('returns no chunks for empty text', () => {
    assert.deepEqual(chunkText(''), []);
    assert.deepEqual(chunkText('   \n\n  '), []);
  });

  it('uses the markdown heading as the chunk label', () => {
    const chunks = chunkText('# Turnaround\n\nMedian improved to 4.2 days.\n');
    assert.ok(chunks.length >= 1);
    assert.equal(chunks[0]!.label, 'Turnaround');
    assert.match(chunks[0]!.text, /4\.2 days/);
  });

  it('numbers chunks from zero with no gaps', () => {
    const chunks = chunkText('# A\n\n' + 'word '.repeat(400) + '\n\n# B\n\nmore text\n');
    assert.deepEqual(
      chunks.map((c) => c.ordinal),
      chunks.map((_, i) => i),
    );
  });

  it('splits an oversized section into overlapping windows', () => {
    // Sizing is in TOKENS (MAX_TOKENS = 800 => ~3200 chars), not characters.
    const chunks = chunkText('# Big\n\n' + 'lorem ipsum dolor sit amet '.repeat(400));
    assert.ok(chunks.length > 1, 'a section larger than MAX_TOKENS must be split');
    for (const c of chunks) {
      assert.ok(c.text.length <= 800 * 4 + 8, `chunk ${c.ordinal} is ${c.text.length} chars`);
    }
  });

  it('keeps each heading section as its own chunk so labels survive', () => {
    const md = [
      '# Doc',
      '',
      'Intro line.',
      '',
      '## Alpha',
      '',
      'Alpha body about calibration.',
      '',
      '## Beta',
      '',
      'Beta body about reagents.',
      '',
    ].join('\n');
    const chunks = chunkText(md);
    const labels = chunks.map((c) => c.label);
    assert.ok(labels.includes('Alpha'), 'Alpha section must keep its label');
    assert.ok(labels.includes('Beta'), 'Beta section must keep its label');
    assert.equal(labels.filter((l) => l === 'Alpha').length, 1, 'sections must not be merged');
  });
});
