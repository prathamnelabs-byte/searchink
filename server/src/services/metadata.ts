/**
 * Metadata extraction: what we know about a document beyond its text.
 *
 * Before this module a search result knew only title, path and modified date.
 * These are the fields people actually use to decide which file is the right
 * one: who wrote it, what language it is, how big it is, when the *content*
 * was written (not when the file was last touched), and what kind of document
 * it is (invoice vs report vs code vs photo).
 *
 * Deliberately cheap and rule-based: no network calls, no model. Everything
 * runs on the string we already have in memory during ingest, so it adds
 * roughly a millisecond per document and can never fail the ingest.
 * Anything that throws is swallowed - metadata is a bonus, never a blocker.
 */
import path from 'node:path';

export interface DocMeta {
  author?: string | null;
  language?: string | null;
  wordCount?: number | null;
  pageCount?: number | null;
  byteSize?: number | null;
  sourceDate?: Date | null;
  docKind?: string | null;
}

/** First non-empty line matching one of these, minus the label. */
const AUTHOR_PATTERNS: RegExp[] = [
  /^\s*(?:author|prepared by|created by|submitted by|approved by|written by|owner)\s*[:\-]\s*(.+)$/im,
];

/** Dates written inside the document, e.g. "12 August 2026" or 2026-08-12. */
const DATE_PATTERNS: RegExp[] = [
  /\b(\d{4})-(\d{2})-(\d{2})\b/,
  /\b(\d{1,2})\s+(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b/i,
];

const MONTHS: Record<string, number> = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
  july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
};

/**
 * Coarse document type, matched against the text and filename. Order matters:
 * the first hit wins, so more specific rules come first.
 */
const KIND_RULES: Array<[string, RegExp]> = [
  ['invoice', /\b(invoice|bill to|gst(in)?|tax invoice|amount due|payment terms)\b/i],
  ['purchase order', /\b(purchase order|po number|po-\d+)\b/i],
  ['resume', /\b(curriculum vitae|\bresume\b|work experience|education)\b/i],
  ['email', /\b(subject:|dear (sir|madam|team)|regards,|sent from my)\b/i],
  ['report', /\b(report|findings|recommendations|executive summary|quarterly)\b/i],
  ['spreadsheet', /\b(sheet\d|column|row|total|subtotal)\b/i],
  ['code', /\b(function|const |import |class |def |package |#include)\b/],
  ['meeting notes', /\b(agenda|attendees|action items|next steps|minutes of)\b/i],
  ['contract', /\b(agreement|terms and conditions|clause|party of the first part|signature)\b/i],
  ['certificate', /\b(certificate|certified|this is to certify)\b/i],
];

/** Very small language signal: stop-word frequency in the first 2 KB. */
const LANG_STOPWORDS: Record<string, RegExp> = {
  en: /\b(the|and|for|with|that|this|from|are|was|have)\b/gi,
  es: /\b(el|la|los|las|que|para|con|por|una|del)\b/gi,
  fr: /\b(le|la|les|des|une|est|pour|avec|que|dans)\b/gi,
  de: /\b(der|die|das|und|ist|f\u00fcr|mit|ein|eine|nicht)\b/gi,
  hi: /[\u0900-\u097F]/g,
};

/** Readable extension -> doc kind, used when the text gives no signal. */
const KIND_BY_EXT: Record<string, string> = {
  '.pdf': 'document', '.docx': 'document', '.doc': 'document',
  '.xlsx': 'spreadsheet', '.xls': 'spreadsheet', '.csv': 'spreadsheet',
  '.pptx': 'presentation', '.ppt': 'presentation',
  '.jpg': 'photo', '.jpeg': 'photo', '.png': 'photo', '.gif': 'photo',
  '.webp': 'photo', '.heic': 'photo', '.bmp': 'photo', '.tiff': 'photo',
  '.mp4': 'video', '.mov': 'video', '.mkv': 'video', '.avi': 'video',
  '.webm': 'video', '.m4v': 'video',
  '.mp3': 'audio', '.wav': 'audio', '.m4a': 'audio',
  // Text formats used to fall through to null, so a note showed no category at all.
  '.md': 'note', '.markdown': 'note', '.txt': 'document',
  '.js': 'code', '.ts': 'code', '.py': 'code', '.java': 'code', '.go': 'code',
  '.rs': 'code', '.sql': 'code', '.sh': 'code', '.html': 'code', '.css': 'code',
};

/** Formats where the container settles the family and a text guess must not override it. */
const SPREADSHEET_EXT = new Set(['.xlsx', '.xls', '.csv']);
const PRESENTATION_EXT = new Set(['.pptx', '.ppt', '.key']);

function findAuthor(text: string): string | null {
  const head = text.slice(0, 3000);
  for (const re of AUTHOR_PATTERNS) {
    const m = re.exec(head);
    if (m && m[1]) {
      const v = m[1].trim().replace(/\s{2,}/g, ' ');
      // Guards: a name is short, has no sentence punctuation, is not a
      // heading ("Key Responsibilities", "Risk Mitigation") and is not
      // shouted in capitals. Documents often carry a heading right after an
      // "Author:" label, and recording that as a person is worse than
      // recording nothing.
      const looksLikeHeading = /^[A-Z0-9\s&\-]{8,}$/.test(v)
        || /\b(responsibilit|mitigation|description|summary|overview|plan|agenda|introduction|contents?|section|part|chapter|figure|table|appendix|review|reflection|notes?)\b/i.test(v)
        || v.split(/\s+/).length > 6
        // A name is title-cased words of letters; a table header is not.
        // "Files", "Task Assigned To Status", "Technology Used" all fail this.
        || !/^[A-Za-z][A-Za-z'\u2019.\-]*(\s+[A-Za-z][A-Za-z'\u2019.\-]*){0,3}$/.test(v)
        // ...and these words never appear in a person's name, so a value
        // built out of them is a label the document happened to print.
        || /\b(files?|documents?|folder|product|technology|used|task|assigned|status|name|title|date|page|number|total|item|value|details?|information|data|list|column|row|sample|example|reference|source|type|code|team|dept|department|company|project)\b/i.test(v);
      if (v.length >= 3 && v.length <= 80 && !/[.;!?]/.test(v) && !looksLikeHeading) return v;
    }
  }
  return null;
}

function findSourceDate(text: string): Date | null {
  const head = text.slice(0, 5000);
  for (const re of DATE_PATTERNS) {
    const m = re.exec(head);
    if (!m) continue;
    if (re === DATE_PATTERNS[0]) {
      const d = new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00Z`);
      if (!Number.isNaN(d.getTime()) && d.getFullYear() > 1990 && d.getFullYear() < 2100) return d;
    } else {
      const month = m[2] ? MONTHS[m[2].toLowerCase()] : undefined;
      if (month !== undefined) {
        const d = new Date(Date.UTC(Number(m[3]), month, Number(m[1])));
        if (!Number.isNaN(d.getTime()) && d.getFullYear() > 1990 && d.getFullYear() < 2100) return d;
      }
    }
  }
  return null;
}

function detectLanguage(text: string): string | null {
  const sample = text.slice(0, 2000);
  if (!sample.trim()) return null;
  let best: string | null = null;
  let bestHits = 0;
  for (const [lang, re] of Object.entries(LANG_STOPWORDS)) {
    const hits = (sample.match(re) || []).length;
    if (hits > bestHits) { bestHits = hits; best = lang; }
  }
  // Three hits is noise-level for a 2 KB sample; below that say nothing
  // rather than guessing wrong.
  return bestHits >= 3 ? best : null;
}

function classify(text: string, filePath: string): string | null {
  const ext = path.extname(filePath || '').toLowerCase();
  const base = KIND_BY_EXT[ext];
  // Media are classified by what they are, not what they contain.
  if (base === 'photo' || base === 'video' || base === 'audio') return base;

  // A genre may never contradict the container. A PDF about revenue is still a
  // PDF, not a spreadsheet — this is how 13 PDFs and 17 DOCX files were stored as
  // "spreadsheet", which showed up as wrong categories in search results.
  for (const [kind, re] of KIND_RULES) {
    if (!re.test(text)) continue;
    if (kind === 'spreadsheet' && !SPREADSHEET_EXT.has(ext)) continue;
    if (kind === 'presentation' && !PRESENTATION_EXT.has(ext)) continue;
    if ((kind === 'photo' || kind === 'video' || kind === 'audio') && base !== kind) continue;
    return kind;
  }
  return base ?? null;
}

/**
 * Extract every metadata field in one pass. Never throws.
 *
 * @param text    extracted document text (already sanitised)
 * @param filePath the document's path or name, for extension-based hints
 * @param mtime   source-updated timestamp from the filesystem/connector
 * @param size    file size in bytes, when known
 */
export function extractMeta(
  text: string,
  filePath: string,
  mtime?: Date | null,
  size?: number | null,
): DocMeta {
  try {
    const body = text || '';
    const words = body.trim() ? body.trim().split(/\s+/).length : 0;
    // PDF/DOCX page estimate: ~500 words per page is the standard heuristic.
    const pageCount = words > 0 ? Math.max(1, Math.round(words / 500)) : null;
    return {
      author: findAuthor(body),
      language: detectLanguage(body),
      wordCount: words,
      pageCount,
      byteSize: typeof size === 'number' ? size : null,
      sourceDate: findSourceDate(body) ?? (mtime instanceof Date ? mtime : null),
      docKind: classify(body, filePath),
    };
  } catch {
    return {};
  }
}
