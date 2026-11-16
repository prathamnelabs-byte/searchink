/**
 * Naming a downloaded file.
 *
 * A file keeps the name the sender gave it: "IMG_20261021", "+917802805804",
 * "09432bc", "document (3)". A week later nothing finds it, because the name
 * carries no information a person would ever search for.
 *
 * Two jobs here:
 *   looksUnnamed  - is this name worth interrupting someone about?
 *   suggestTitle  - what would a good name be, taken from the file's own words?
 *
 * Both are deliberately conservative. A name is only "bad" when it is clearly
 * meaningless (a number, a hash, a default), and a suggestion is only made from
 * text that is actually in the document - never invented, never a guess about
 * what the file "might" be.
 */

/** Extensions we keep as-is: a rename must not change the file's real type. */
/** A source file's name is its identity; renaming it to prose helps nobody. */
const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|sh|ps1|sql|json|ya?ml|toml|ini|lock)$/i;

export function isSourceFile(filePath: string | null | undefined): boolean {
  return CODE_EXT.test(String(filePath ?? '').trim());
}

function extensionOf(filePath: string): string {
  const m = /(\.[a-z0-9]{1,8})$/i.exec(String(filePath || '').trim());
  return m && m[1] ? m[1].toLowerCase() : '';
}

/**
 * True when a name carries no information a person would search for.
 *
 * Masked numbers ("+117****0583") are included on purpose: that is exactly what
 * the WhatsApp connector stores, and it is unsearchable to a human.
 */
export function looksUnnamed(title: string | null | undefined): boolean {
  const t = String(title ?? '').trim();
  if (!t) return true;
  if (t.length <= 3) return true;
  // A bare or masked phone number.
  if (/^\+?[\d\s*\-()]{6,}$/.test(t)) return true;
  // A hex id / hash.
  if (/^[0-9a-f]{16,}$/i.test(t)) return true;
  // Default names devices and apps produce.
  if (/^(untitled|image|img|scan|document|file|whatsapp image|photo|screenshot|download)[\s_\-]*(\d+|\(\d+\))?$/i.test(t)) return true;
  // A short letter followed by six or more digits: IMG0001, DSC01234.
  if (/^[a-z]?\d{6,}$/i.test(t)) return true;

  // A download named by its transport, not by a person: xj8Kq2vB, a3F9kLm2,
  // f7c2b91e. One unbroken run of letters and digits with no vowel a human
  // could say is a token, and nobody will ever search for it.
  const stem = t.replace(/\.[a-z0-9]{1,8}$/i, '');
  if (/^[a-z0-9]{6,}$/i.test(stem)) {
    const letters = (stem.match(/[a-z]/gi) || []).length;
    const digits = (stem.match(/[0-9]/g) || []).length;
    const vowels = (stem.match(/[aeiou]/gi) || []).length;
    if (letters > 0 && digits > 0 && vowels <= 1) return true;
    if (letters >= 2 && digits >= 4 && digits / stem.length >= 0.4) return true;
  }
  return false;
}

const STOP_LEAD = /^(dear|hi|hello|hey|to whom it may concern|gentlemen|sir|madam)\b/i;

/**
 * Lines that are syntax, not a title. A source file's first line is almost always
 * an import or a shebang, and suggesting it as a filename produces
 * "import asyncio, json, subprocess.py" - a worse name than the one being fixed.
 */
const CODE_LINE = /^\s*(#!|import\s|from\s+\S+\s+import|package\s|using\s|#include|#define|require\(|const\s|let\s|var\s|function\s|export\s|class\s|def\s|public\s|private\s|return\s|if\s*\(|for\s*\(|while\s*\(|\/\/|\/\*|\*|<\?xml|<html|\{|\}|\[)/i;

/** Does this line read like a title rather than a sentence, address or boilerplate? */
function plausibleTitle(line: string): boolean {
  const t = line.trim();
  if (t.length < 12 || t.length > 90) return false;
  if (CODE_LINE.test(t)) return false;                         // syntax, not prose
  if (/https?:\/\//i.test(t)) return false;
  if (/^[\d\s.,:;|\-/\\()]+$/.test(t)) return false;          // numbers/punctuation only
  if (STOP_LEAD.test(t)) return false;                         // letter opening
  if (/@/.test(t)) return false;                               // an address line
  // Code, not prose. Underscores, semicolons, braces, arrows and an
  // "identifier = / :" opening are all syntax; a heading never needs them.
  if (/[;{}]|=>|__/.test(t)) return false;
  if (/^[A-Za-z_$][\w.$]*\s*[:=]/.test(t)) return false;
  if (/\(\s*\)/.test(t)) return false;                        // empty call parens
  const letters = (t.match(/[a-z]/gi) || []).length;
  if (letters < 8) return false;
  const digits = (t.match(/\d/g) || []).length;
  if (digits > letters) return false;                          // mostly numbers
  // Reject a line that is one long unbroken token (base64, ids).
  const longest = t.split(/\s+/).reduce((a, w) => Math.max(a, w.length), 0);
  if (longest > 40) return false;
  // A line needs word structure: at least two words, or a word of real length.
  const words = t.split(/\s+/).filter((w) => /[a-z]{2,}/i.test(w));
  if (words.length < 3) return false;
  return true;
}

function tidy(s: string): string {
  return s
    .replace(/^[#>*\-\s]+/, '')                 // markdown / bullet lead-ins
    .replace(/\s+/g, ' ')
    .replace(/[.,;:|\-–—]+$/, '')               // trailing punctuation
    .replace(/[\\/:*?"<>|]+/g, ' ')             // characters illegal in a filename
    .trim();
}

/**
 * A name taken from the document's own first lines, with its real extension kept.
 *
 * Returns null when the text offers nothing better than what the file already
 * has - a suggestion is only useful if it is more searchable than the current name.
 */
export function suggestTitle(
  text: string | null | undefined,
  filePath: string | null | undefined,
  fallbackLabel?: string | null,
): string | null {
  const ext = extensionOf(filePath ?? '');
  const body = String(text ?? '').replace(/\r/g, '');
  const lines = body.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 40);

  for (const raw of lines) {
    if (!plausibleTitle(raw)) continue;
    let candidate = tidy(raw);
    // Keep it filename-sized.
    if (candidate.length > 70) {
      candidate = candidate.slice(0, 70).replace(/\s+\S*$/, '').trim();
    }
    if (candidate.length < 8) continue;
    // Do not double the extension if the heading already carries it.
    const hasExt = ext && candidate.toLowerCase().endsWith(ext);
    const name = hasExt ? candidate : candidate + ext;
    if (name.length <= 120) return name;
  }

  // Nothing quotable: fall back to the file's kind plus the date, which at least
  // says what it is and when it arrived. Never a filename made of nothing.
  if (fallbackLabel) {
    const stamp = new Date().toISOString().slice(0, 10);
    return `${tidy(fallbackLabel)} ${stamp}${ext}`;
  }
  return null;
}
