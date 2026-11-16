/**
 * Ask before guessing.
 *
 * "adityab sent me a mail" is not answerable by a search engine, because it may
 * be three Adityas. The old behaviour picked whichever passage scored highest and
 * answered as if certain — confidence over a coin toss.
 *
 * Matching is against a cached index of real senders rather than the casing of
 * the question, so "kishan", "Kishan" and "adityab" all resolve the same way. The
 * three outcomes are:
 *   - one clear person  -> let the answer proceed (no interruption)
 *   - several people    -> ask which one, with a short list
 *   - nobody by that name -> offer the closest names instead of inventing an answer
 */
import { queryAs } from '../db.js';

export interface PersonCandidate {
  name: string;
  address: string | null;
  source: string;
  messages: number;
  last_seen: string | null;
}

export interface Ambiguity {
  mention: string;
  /** 'choice' = several people match; 'unknown' = nobody does. */
  kind: 'choice' | 'unknown' | 'assume';
  question: string;
  candidates: PersonCandidate[];
}

interface IndexedPerson extends PersonCandidate {
  fullLower: string;
  firstLower: string;
  surnameLower: string;
  normalized: string;
}

const STOP = new Set([
  'the', 'and', 'but', 'for', 'from', 'with', 'about', 'what', 'when', 'where', 'who',
  'which', 'how', 'why', 'did', 'does', 'send', 'sent', 'mail', 'mails', 'email', 'emails',
  'message', 'messages', 'chat', 'chats', 'please', 'show', 'give', 'tell', 'find', 'last',
  'today', 'yesterday', 'this', 'that', 'these', 'those', 'there', 'their', 'them', 'then',
  'than', 'have', 'has', 'had', 'was', 'were', 'are', 'not', 'all', 'any', 'much', 'many',
  'more', 'most', 'some', 'also', 'can', 'could', 'should', 'would', 'will', 'just', 'now',
  'new', 'old', 'need', 'want', 'got', 'use', 'used', 'says', 'said', 'ask', 'asked',
  'reply', 'replied', 'forward', 'forwarded', 'attachment', 'attached', 'document',
  'documents', 'file', 'files', 'report', 'reports', 'inbox', 'thread', 'conversation',
  'whatsapp', 'gmail', 'drive', 'google', 'monday', 'tuesday', 'wednesday', 'thursday',
  'friday', 'saturday', 'sunday', 'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december', 'anyone', 'someone',
  'person', 'people', 'contact', 'also', 'been', 'being', 'into', 'over', 'under', 'after',
  'they', 'them', 'she', 'him', 'her', 'you', 'your', 'mine', 'ours', 'anybody', 'everyone',
  'before', 'again', 'every', 'each', 'other', 'same', 'such', 'only', 'very', 'well',
]);

const CACHE_MS = 5 * 60 * 1000;
let cache: { tenantId: string; at: number; people: IndexedPerson[] } | null = null;

function normalise(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** One entry per person, keeping the channel where they are most active. */
async function peopleIndex(tenantId: string): Promise<IndexedPerson[]> {
  if (cache && cache.tenantId === tenantId && Date.now() - cache.at < CACHE_MS) {
    return cache.people;
  }
  const { rows } = await queryAs<PersonCandidate>(
    tenantId,
    `SELECT sender_name AS name,
            sender_address AS address,
            connector AS source,
            count(*)::int AS messages,
            max(occurred_at)::text AS last_seen
       FROM messages
      WHERE tenant_id = $1
        AND sender_name IS NOT NULL
        AND length(sender_name) > 2
      GROUP BY 1, 2, 3
      ORDER BY 4 DESC
      LIMIT 4000`,
    [tenantId],
  );

  const best = new Map<string, PersonCandidate>();
  for (const row of rows) {
    const key = String(row.name ?? '').trim();
    if (!key) continue;
    const prev = best.get(key);
    if (!prev || Number(row.messages) > Number(prev.messages)) best.set(key, row);
  }

  const people: IndexedPerson[] = [];
  for (const [name, row] of best) {
    const parts = name.toLowerCase().split(/\s+/).filter(Boolean);
    people.push({
      ...row,
      name: String(name ?? row.name ?? ''),
      fullLower: name.toLowerCase(),
      firstLower: parts[0] ?? '',
      surnameLower: parts.length > 1 ? String(parts[parts.length - 1] ?? '') : '',
      normalized: normalise(name),
    });
  }
  cache = { tenantId, at: Date.now(), people };
  return people;
}

/** Every meaningful word in the question, in any casing. */
export function questionTokens(question: string): string[] {
  return words(question);
}

function words(question: string): string[] {
  return Array.from(new Set(
    question.split(/[^A-Za-z0-9'-]+/)
      .filter((w) => /^[A-Za-z]/.test(w) && w.length >= 3 && !STOP.has(w.toLowerCase()))
      .map((w) => w.toLowerCase()),
  )).slice(0, 8);
}

/**
 * Does one word point at this person?
 *
 * Covers the ways people actually write a name: "kishan", "kishan patel",
 * "patel", and the address-book shorthand "adityab" (first name + surname
 * initial), which is how Outlook and Gmail label people.
 */
/** Consider names one keystroke apart identical: "aaditya" is "aditya". */
export function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 2) return 99;
  const prev: number[] = [];
  const cur: number[] = [];
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min((prev[j] as number) + 1, (cur[j - 1] as number) + 1, (prev[j - 1] as number) + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j] as number;
  }
  return prev[b.length] as number;
}


/**
 * How likely is this word to be this person's name, 0..1?
 *
 * People write the same name many ways: "vishwas" for Vishvas, "vishu" as a
 * nickname, "vish" as shorthand, one letter mistyped. Absolute edit distance
 * fails on all of those, so this scales the allowance with the length of the
 * name and also accepts prefixes in either direction.
 */
export function nameScore(token: string, name: string): number {
  const t = String(token).toLowerCase().replace(/[^a-z]/g, '');
  const full = String(name).toLowerCase().replace(/[^a-z]/g, '');
  const first = (String(name).toLowerCase().split(/\s+/)[0] ?? '').replace(/[^a-z]/g, '');
  if (t.length < 3 || !first) return 0;
  if (t === first || t === full) return 1;

  // Shorthand and nicknames: "vish" inside "vishvas", "vishu" from "vishvas".
  if (t.length >= 3 && (first.startsWith(t) || full.startsWith(t))) return 0.95;
  if (t.length >= 4 && (t.startsWith(first) || t.startsWith(full))) return 0.9;

  const dFirst = editDistance(t, first);
  const rFirst = 1 - dFirst / Math.max(t.length, first.length);
  const dFull = editDistance(t, full);
  const rFull = 1 - dFull / Math.max(t.length, full.length);
  return Math.max(rFirst, rFull);
}

/** Close enough to be the same person without asking. */
export const NAME_MATCH = 0.8;

function matches(person: IndexedPerson, token: string): boolean {
  if (!/^[A-Za-z]/.test(token)) return false;
  return nameScore(token, person.name) >= NAME_MATCH;
}

/** The first three letters, used to suggest names close to a typo. */
function nearMiss(person: IndexedPerson, token: string): boolean {
  const head = token.slice(0, 3);
  if (head.length < 3) return false;
  return person.normalized.startsWith(head) || person.firstLower.startsWith(head);
}

export async function findAmbiguities(tenantId: string, question: string): Promise<Ambiguity[]> {
  const tokens = words(question);
  if (!tokens.length) return [];
  const people = await peopleIndex(tenantId);
  if (!people.length) return [];

  const out: Ambiguity[] = [];

  for (const token of tokens) {
    const hits = people.filter((p) => matches(p, token));
    const names = new Set(hits.map((p) => p.name));

    // Already named in full ("Kishan Patel")? Then there is nothing to ask, even
    // though the first name alone was ambiguous. Chat names carry emoji and
    // statuses, so compare the first name and the start of the surname rather
    // than the whole string.
    const lowerQ = question.toLowerCase();
    const explicit = hits.filter((p) => {
      const parts = p.fullLower.split(/\s+/).filter(Boolean);
      const first = parts[0] ?? '';
      const surname = parts[parts.length - 1] ?? '';
      return Boolean(first) && lowerQ.includes(first)
        && Boolean(surname) && lowerQ.includes(surname.slice(0, 4));
    });
    if (new Set(explicit.map((p) => p.name)).size === 1) continue;

    if (names.size >= 2) {
      const chosen: PersonCandidate[] = Array.from(names).slice(0, 5).map((n) => {
        const p = hits.find((h) => h.name === n)!;
        return { name: p.name, address: p.address, source: p.source, messages: p.messages, last_seen: p.last_seen };
      });
      out.push({
        mention: token,
        kind: 'choice',
        question: 'Which ' + String(hits[0]?.name ?? token).split(/\s+/)[0] +
          ' do you mean? I found ' + names.size + ' people.',
        candidates: chosen,
      });
      continue;
    }

    // Exactly one person: no question needed, the answer can proceed.
    if (names.size === 1) continue;

    // Nobody by that name. Only speak up when the word looks like a name and
    // something close exists — otherwise every ordinary word becomes a question.
    const capitalised = /^[A-Z]/.test(token) || token.length >= 5;
    if (!capitalised) continue;
    const close = people.filter((p) => nearMiss(p, token)).slice(0, 4);
    if (!close.length) continue;
    // One close match and the question is already answered: assuming beats
    // interrupting, as long as we say what we assumed.
    const only = close.length === 1 ? close[0] : null;
    out.push({
      mention: token,
      kind: only ? 'assume' : 'unknown',
      question: only
        ? 'I have no messages from "' + token + '". Assuming you mean ' + only.name + '.'
        : 'I have no messages from anyone called "' + token + '". Did you mean one of these?',
      candidates: close.map((p) => ({
        name: p.name, address: p.address, source: p.source, messages: p.messages, last_seen: p.last_seen,
      })),
    });
  }

  return out.slice(0, 2);
}


/**
 * The single person a question refers to, if there is exactly one.
 *
 * Resolving quietly is not enough: the retrieval step still has to be told, or it
 * searches the misspelling, finds nothing, and answers from an unrelated passage.
 * So the caller gets the matched word back to build a hint with.
 */
export async function resolveOne(
  tenantId: string, question: string,
): Promise<{ token: string; person: PersonCandidate } | null> {
  const tokens = words(question);
  if (!tokens.length) return null;
  const people = await peopleIndex(tenantId);
  if (!people.length) return null;

  const matched = new Map<string, { token: string; person: IndexedPerson }>();
  for (const token of tokens) {
    for (const person of people) {
      if (matches(person, token)) matched.set(person.name, { token, person });
    }
  }
  const names = new Set(Array.from(matched.values()).map((m) => m.person.name));
  if (names.size !== 1) return null;
  const only = Array.from(matched.values())[0]!;
  return {
    token: only.token,
    person: {
      name: only.person.name, address: only.person.address, source: only.person.source,
      messages: only.person.messages, last_seen: only.person.last_seen,
    },
  };
}


/**
 * Does the question refer to a person at all?
 *
 * Used to decide whether an unresolved name may fall back to "the most recent
 * thread". It may not: falling back after a failed name match is how a question
 * about one person gets answered from somebody else's chat.
 */
export async function questionNamesPerson(tenantId: string, question: string): Promise<boolean> {
  const tokens = words(question);
  if (!tokens.length) return false;
  const people = await peopleIndex(tenantId);
  if (!people.length) return false;
  return tokens.some((token) => people.some((p) => matches(p, token) || nearMiss(p, token)));
}

/** Turn the chosen person into a sentence the retrieval step cannot misread. */
export function resolutionHint(resolved: {
  mention: string; name: string; address?: string | null; source?: string | null;
}): string {
  const where = resolved.source ? ' on ' + resolved.source : '';
  const how = resolved.address ? ' <' + resolved.address + '>' : '';
  return 'The person meant by "' + resolved.mention + '" is ' + resolved.name + how + where + '.';
}
