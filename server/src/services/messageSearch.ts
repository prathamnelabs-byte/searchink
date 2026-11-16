/**
 * Message retrieval for the assistant.
 *
 * The document pipeline joins messages through `documents` and `chunks`, so a
 * WhatsApp message only surfaces if it happens to have an indexed document
 * behind it. Chat questions ("what did Khetan say about the invoice?") are the
 * most natural questions this product gets, and they must not depend on that
 * join.
 *
 * This searches `messages` directly, with OR semantics: "Vishwas Khetan" is two
 * people, and an AND query for both names in one message is almost always
 * empty. Results are re-ranked by how many of the question's terms a message
 * actually contains, so a thread that mentions both people beats one that
 * mentions either.
 */
import { queryAs } from '../db.js';
import { NAME_MATCH, nameScore, questionNamesPerson, questionTokens } from './disambiguation.js';

export interface ChatHit {
  id: string;
  connector: string;
  thread_id: string;
  thread_title: string | null;
  sender: string | null;
  occurred_at: string | null;
  subject: string | null;
  body: string;
  direction?: string;
}

/** Words that carry the QUESTION, not the topic. Searching them finds noise. */
const STOP = new Set([
  'what', 'whats', 'who', 'whom', 'when', 'where', 'why', 'how', 'did', 'does', 'do',
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'for', 'from', 'with',
  'about', 'into', 'over', 'after', 'before', 'between', 'me', 'my', 'our', 'i', 'we',
  'you', 'your', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'has', 'have', 'had',
  'any', 'all', 'some', 'that', 'this', 'these', 'those', 'it', 'its', 'they', 'them',
  'their', 'he', 'she', 'his', 'her', 'say', 'says', 'said', 'telling', 'tell', 'told',
  'discuss', 'discussed', 'discussing', 'talk', 'talked', 'mention', 'mentioned',
  'message', 'messages', 'msg', 'chat', 'chats', 'whatsapp', 'whatsap', 'email', 'emails',
  'mail', 'mails', 'gmail', 'inbox', 'thread', 'threads', 'conversation', 'conversations',
  'sent', 'send', 'received', 'receive', 'get', 'got', 'last', 'latest', 'recent',
  'recently', 'please', 'show', 'give', 'there', 'which', 'much', 'many', 'us', 'thing',
  'things', 'anything', 'something', 'know', 'want', 'need', 'can', 'could', 'would',
  'should', 'exactly', 'again', 'also', 'more', 'most', 'ever', 'anyone', 'someone',
  'other', 'person', 'people', 'somebody', 'nobody', 'everyone', 'anybody', 'guy',
  // Date words are a RANGE, not a name: "today's messages" was matching a
  // thread titled "... India: today" and returning nothing.
  'today', 'todays', 'yesterday', 'yesterdays', 'tonight', 'tomorrow', 'week', 'weeks',
  'month', 'months', 'day', 'days', 'date', 'so', 'far',
]);

const STOP_MULTI = [/\bwhats?\s*app\b/g, /\be-?mail\b/g];

/** Content terms, longest first so multiword names win. */
export function chatTerms(q: string): string[] {
  let s = q.toLowerCase();
  for (const re of STOP_MULTI) s = s.replace(re, ' ');
  s = s.replace(/[^a-z0-9@.+'\s-]/g, ' ').replace(/['’-]/g, ' ');
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of s.split(/\s+/)) {
    const w = raw.trim();
    if (w.length < 2 || STOP.has(w)) continue;
    if (seen.has(w)) continue;
    seen.add(w);
    out.push(w);
  }
  return out.slice(0, 12);
}

const EXPR = `coalesce(m.subject,'') || ' ' || coalesce(m.body_text,'') || ' ' || coalesce(m.sender_name,'') || ' ' || coalesce(m.sender_address,'')`;

/** Strip tsquery syntax so a stray quote or colon can't throw. */
function tsLiteral(t: string): string {
  return t.replace(/[^a-z0-9@.+]/g, '').trim();
}

function clamp(s: string | null, n: number): string {
  // Reading-time cleanup as well as ingest-time: newsletters already stored with
  // their CSS still have to render as prose in an answer.
  const t = (s ?? '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/@media[^{]*\{(?:[^{}]*\{[^{}]*\}[^{}]*)*\}/g, ' ')
    .replace(/@media[^{]*\{[^}]*\}/g, ' ')
    .replace(/\{[^{}]*:[^{}]*\}/g, ' ')
    .replace(/&(?:amp;)+/g, '&')
    .replace(/&(?:gt|lt|quot|#39|#x27);/gi, ' ')
    .replace(/&(?:nbsp|#160);/gi, ' ')
    .replace(/\[data-snippet\]/gi, ' ')
    // Any run of CSS class selectors — ".o_layout .o_mail_wrapper > .x" —
    // with or without the angle brackets that html-to-text leaves as &gt;.
    .replace(/(?:[.#][a-z_][\w-]*\s*(?:[>+~,]|\s)\s*)+/gi, ' ')
    .replace(/[.#][a-z_][\w-]*/gi, ' ')
    // Pseudo-selectors and bare tag chains ("h1 :not( ) p li ul") left by
    // html-to-text when a newsletter inlines its stylesheet as text.
    .replace(/:not\([^)]*\)/gi, ' ')
    .replace(/\b(?:h[1-6]|p|li|ul|ol|div|span|td|tr|table|tbody|thead|img|br|strong|em|blockquote|small)(?:\s+(?:h[1-6]|p|li|ul|a|td|tr|span|div|small))+\b/gi, ' ')
    .replace(/[{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

export async function searchMessages(
  tenantId: string,
  question: string,
  opts: { connectors?: string[] | null; limit?: number } = {},
): Promise<ChatHit[]> {
  const terms = chatTerms(question).map(tsLiteral).filter((t) => t.length > 1);
  if (!terms.length) return [];
  const connectors = opts.connectors && opts.connectors.length ? opts.connectors : null;
  const limit = Math.min(Math.max(opts.limit ?? 10, 1), 40);

  // OR the terms. A message matching one rare name is worth more than a message
  // matching three common ones, which is what ts_rank_cd already models.
  const tsq = terms.map((t) => `${t}:*`).join(' | ');

  const run = async (sql: string, params: unknown[]): Promise<ChatHit[]> => {
    const res = await queryAs<ChatHit>(tenantId, sql, params);
    return res.rows;
  };

  const base = `
    SELECT m.id::text               AS id,
           m.connector              AS connector,
           m.thread_id::text        AS thread_id,
           t.title                  AS thread_title,
           coalesce(nullif(m.sender_name, ''), m.sender_address) AS sender,
           m.occurred_at::text      AS occurred_at,
           m.subject                AS subject,
           coalesce(nullif(m.body_text, ''), m.snippet, '')    AS body
      FROM messages m
      LEFT JOIN message_threads t ON t.id = m.thread_id AND t.tenant_id = m.tenant_id
     WHERE m.tenant_id = $1
       AND ($2::text[] IS NULL OR m.connector = ANY($2))`;

  let rows: ChatHit[] = [];
  try {
    rows = await run(
      `${base}
         AND to_tsvector('english', ${EXPR}) @@ to_tsquery('english', $3)
       ORDER BY ts_rank_cd(to_tsvector('english', ${EXPR}), to_tsquery('english', $3)) DESC,
                m.occurred_at DESC NULLS LAST
       LIMIT ${limit * 4}`,
      [tenantId, connectors, tsq],
    );
  } catch {
    rows = [];
  }

  // Names are often hyphenated, initialised or spelled differently ("Vishwas"
  // vs "Vishvas"), which the stemmer does not bridge. A plain substring pass
  // costs one sequential scan over a capped window and finds them.
  if (!rows.length) {
    const pats = terms.slice(0, 6).map((t) => `%${t}%`);
    try {
      rows = await run(
        `${base}
           AND (m.body_text ILIKE ANY($3) OR m.subject ILIKE ANY($3)
                OR m.sender_name ILIKE ANY($3) OR m.sender_address ILIKE ANY($3))
         ORDER BY m.occurred_at DESC NULLS LAST
         LIMIT ${limit * 4}`,
        [tenantId, connectors, pats],
      );
    } catch {
      rows = [];
    }
  }

  // Re-rank: how many of the question's terms does this message carry?
  const scored = rows.map((r) => {
    const hay = `${r.thread_title ?? ''} ${r.subject ?? ''} ${r.body ?? ''} ${r.sender ?? ''}`.toLowerCase();
    let hits = 0;
    for (const t of terms) if (hay.includes(t)) hits++;
    return { r, hits };
  });

  scored.sort((a, b) => b.hits - a.hits || (b.r.occurred_at ?? '').localeCompare(a.r.occurred_at ?? ''));

  // Collapse near-duplicates: the same 40-character line repeated in five
  // messages is one answer, not five.
  const seen = new Set<string>();
  const out: ChatHit[] = [];
  for (const { r } of scored) {
    const key = (r.body ?? '').slice(0, 80).toLowerCase().replace(/\s+/g, ' ');
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push({ ...r, body: clamp(r.body, 1500), subject: r.subject ? clamp(r.subject, 180) : null });
    if (out.length >= limit) break;
  }
  return out;
}

/** One-line label for the prompt and the citation pill. */
export function chatLabel(h: ChatHit): string {
  const who = h.sender || 'unknown sender';
  const where = h.connector === 'whatsapp' ? 'WhatsApp' : h.connector === 'gmail' ? 'Email' : h.connector;
  const thread = h.thread_title || h.subject || '';
  const when = (h.occurred_at ?? '').slice(0, 10);
  return `${where}${thread ? ' · ' + thread : ''} · from ${who}${when ? ' · ' + when : ''}`;
}

/** A window of time a question asks about ("today", "yesterday", "last 3 days"). */
export interface DateScope {
  from: Date;
  to: Date;
  label: string;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** "today" is a time range, not a keyword — searching the word finds nothing. */
export function parseDateScope(q: string, now: Date = new Date()): DateScope | null {
  const s = q.toLowerCase();
  const startOfDay = (d: Date) => {
    const x = new Date(d);
    x.setHours(0, 0, 0, 0);
    return x;
  };
  const addDays = (d: Date, n: number) => {
    const x = new Date(d);
    x.setDate(x.getDate() + n);
    return x;
  };
  const today = startOfDay(now);

  if (/\btoday\b|\bso far today\b/.test(s)) {
    return { from: today, to: addDays(today, 1), label: 'Today' };
  }
  if (/\byesterday\b/.test(s)) {
    return { from: addDays(today, -1), to: today, label: 'Yesterday' };
  }
  if (/\bthis week\b|\bpast week\b|\blast week\b/.test(s)) {
    const dow = (today.getDay() + 6) % 7; // Monday = 0
    const from = /\blast week\b/.test(s) ? addDays(today, -dow - 7) : addDays(today, -dow);
    const to = /\blast week\b/.test(s) ? addDays(today, -dow) : addDays(today, 1);
    return { from, to, label: /\blast week\b/.test(s) ? 'Last week' : 'This week' };
  }
  if (/\bthis month\b/.test(s)) {
    return { from: new Date(today.getFullYear(), today.getMonth(), 1), to: addDays(today, 1), label: 'This month' };
  }
  if (/\blast month\b/.test(s)) {
    const from = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const to = new Date(today.getFullYear(), today.getMonth(), 1);
    return { from, to, label: 'Last month' };
  }
  const lastN = s.match(/\blast\s+(\d{1,2})\s+days?\b/);
  if (lastN) {
    const n = Math.min(Math.max(parseInt(lastN[1] ?? '7', 10) || 7, 1), 90);
    return { from: addDays(today, -(n - 1)), to: addDays(today, 1), label: `Last ${n} days` };
  }
  const iso = s.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) {
    const d = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    return { from: d, to: addDays(d, 1), label: d.toDateString() };
  }
  // "on the 7 th october 2026" is how people write. The old pattern demanded
  // "on 7th" with no "the" and no space before the suffix, so the date was
  // silently ignored and the question searched every message ever received.
  const normalised = s.replace(/(\d)\s+(st|nd|rd|th)\b/g, '$1$2');
  const onDay = normalised.match(
    /\b(?:on|from)\s+(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s*,?\s*(\d{4})?/,
  );
  if (onDay) {
    const mi = MONTHS.indexOf(onDay[2] ?? 'jan');
    const year = onDay[3] ? Number(onDay[3]) : now.getFullYear();
    const d = new Date(year, mi, Number(onDay[1] ?? '1'));
    if (!onDay[3] && d.getTime() > now.getTime()) d.setFullYear(d.getFullYear() - 1);
    return { from: d, to: addDays(d, 1), label: d.toDateString() };
  }
  return null;
}

/** Every message inside a date window, newest first. */
export async function messagesInScope(
  tenantId: string,
  scope: DateScope,
  opts: { connectors?: string[] | null; direction?: 'in' | 'out' | null; threadId?: string | null; limit?: number } = {},
): Promise<ChatHit[]> {
  const limit = Math.min(Math.max(opts.limit ?? 80, 1), 500);
  const connectors = opts.connectors && opts.connectors.length ? opts.connectors : null;
  const res = await queryAs<ChatHit>(
    tenantId,
    `SELECT m.id::text            AS id,
            m.connector           AS connector,
            m.thread_id::text     AS thread_id,
            t.title               AS thread_title,
            coalesce(nullif(m.sender_name, ''), m.sender_address) AS sender,
            m.occurred_at::text   AS occurred_at,
            m.subject             AS subject,
            coalesce(nullif(m.body_text, ''), m.snippet, '')      AS body,
            m.direction           AS direction
       FROM messages m
       LEFT JOIN message_threads t ON t.id = m.thread_id AND t.tenant_id = m.tenant_id
      WHERE m.tenant_id = $1
        AND m.occurred_at >= $2::timestamptz
        AND m.occurred_at <  $3::timestamptz
        AND ($4::text[] IS NULL OR m.connector = ANY($4))
        AND ($5::text IS NULL OR m.direction = $5)
        AND ($6::uuid IS NULL OR m.thread_id = $6::uuid)
      ORDER BY m.occurred_at DESC NULLS LAST
      LIMIT ${limit}`,
    [tenantId, scope.from.toISOString(), scope.to.toISOString(), connectors, opts.direction ?? null, opts.threadId ?? null],
  ).catch(() => ({ rows: [] as ChatHit[] }));
  return res.rows.map((r) => ({ ...r, body: clamp(r.body, 700) }));
}

/**
 * "What did I last send?" / "What did Khetan send me?"
 *
 * These questions are about ONE conversation and a DIRECTION, and the answer is
 * the message text itself. Ranked keyword search is the wrong tool: it returns
 * whatever mentions the words, in relevance order, from any thread. This
 * resolves the thread by name (or the most recently active one), filters by
 * direction, and takes the latest messages.
 */
export interface ChatLookupResult {
  thread_id: string;
  thread_title: string;
  connector: string;
  direction: 'in' | 'out' | 'both';
  messages: ChatHit[];
}

export function chatDirection(q: string): 'in' | 'out' | 'both' {
  const asksOut = /\b(what did i (?:last |latest )?(?:sent|send|message|say|text|write)|did i (?:send|message|say|text)|i (?:sent|messaged|texted|said|wrote)|my (?:last|latest|recent)|from me|i have (?:sent|messaged|texted))\b/i.test(q);
  // [a-z]\w+ (two letters or more) so "did I send" is not read as "did <name> send".
  const asksIn = /\b(?:sent|send|messaged|message[ds]?|said|say|replied|reply|texted)\s+(?:to\s+)?me\b|\bdid\s+(?:he|she|they|[a-z]\w+)\s+(?:send|message|say|reply|text)\b|\bwhat did\s+(?:he|she|they|[a-z]\w+)\s+(?:send|say|message|reply|text)\b|\bfrom (?:him|her|them)\b/i.test(q);
  if (asksOut && !asksIn) return 'out';
  if (asksIn && !asksOut) return 'in';
  return 'both';
}

/** Resolve the thread a question is about: by name if given, else most recent 1:1 chat. */

/** Saved contact names, so a miss can name the ones that do exist. */
export async function contactNames(tenantId: string, limit = 6, connector: string | null = null): Promise<string[]> {
  const { rows } = await queryAs<{ title: string }>(
    tenantId,
    `SELECT t.title
       FROM message_threads t
      WHERE t.tenant_id = $1
        AND t.title IS NOT NULL
        -- A thread titled "+91..." is an unsaved contact, not a name a person can
        -- ask for. Only titles that begin with a letter are usable here.
        AND ($3::text IS NULL OR t.connector = $3)
        AND t.title ~ '^[A-Za-z]'
        AND length(t.title) > 1
      ORDER BY t.updated_at DESC NULLS LAST
      LIMIT $2::int`,
    [tenantId, limit, connector],
  ).catch(() => ({ rows: [] as { title: string }[] }));
  return rows.map((r) => r.title).filter(Boolean);
}


/** Does this thread actually contain this person? */
export async function threadHasPerson(
  tenantId: string, threadId: string, token: string,
): Promise<boolean> {
  const { rows } = await queryAs<{ name: string }>(
    tenantId,
    `SELECT p->>'name' AS name
       FROM message_threads t, jsonb_array_elements(t.participants) p
      WHERE t.tenant_id = $1 AND t.id = $2::uuid`,
    [tenantId, threadId],
  ).catch(() => ({ rows: [] as { name: string }[] }));
  return rows.some((r) => r.name && nameScore(token, r.name) >= NAME_MATCH);
}

export async function resolveThread(
  tenantId: string,
  question: string,
  connector: string | null = null,
): Promise<{ id: string; title: string; connector: string } | null> {
  const terms = chatTerms(question).slice(0, 6);
  // Whole words only: a plain ILIKE '%person%' matched a repository titled
  // ".../Personal-assistant-ui" when the question said "the other person".
  const pats = terms.map((t) => `\\y${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\y`);

  if (pats.length) {
    const byName = await queryAs<{ id: string; title: string; connector: string }>(
      tenantId,
      `SELECT t.id::text AS id, coalesce(t.title, 'conversation') AS title,
              coalesce(t.connector, 'whatsapp') AS connector
         FROM message_threads t
        WHERE t.tenant_id = $1
          AND ($3::text IS NULL OR t.connector = $3)
          AND t.title ~* ANY($2::text[])
        ORDER BY t.updated_at DESC NULLS LAST
        LIMIT 1`,
      [tenantId, pats, connector],
    ).catch(() => ({ rows: [] as { id: string; title: string; connector: string }[] }));
    if (byName.rows.length) return byName.rows[0] as { id: string; title: string; connector: string };

    // Most WhatsApp threads are titled with a phone number; the person's name
    // lives in `participants`. Without this, "message to Vishwas" could never
    // find the conversation he is actually in.
    const byParticipant = await queryAs<{ id: string; title: string; connector: string }>(
      tenantId,
      `SELECT t.id::text AS id, coalesce(t.title, 'conversation') AS title,
              coalesce(t.connector, 'whatsapp') AS connector
         FROM message_threads t
        WHERE t.tenant_id = $1
          AND ($3::text IS NULL OR t.connector = $3)
          AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(t.participants) p
                 WHERE p->>'name' ~* ANY($2::text[])
                   AND coalesce(p->>'name', '') NOT IN ('You', 'you'))
        ORDER BY jsonb_array_length(t.participants) ASC, t.updated_at DESC NULLS LAST
        LIMIT 1`,
      [tenantId, pats, connector],
    ).catch(() => ({ rows: [] as { id: string; title: string; connector: string }[] }));
    // One letter apart is the same person: "vishwas" vs the saved "Vishvas".
    const peers = await queryAs<{ name: string; id: string; title: string; connector: string; size: number }>(
      tenantId,
      `SELECT p->>'name' AS name, t.id::text AS id,
              coalesce(t.title, 'conversation') AS title,
              coalesce(t.connector, 'whatsapp') AS connector,
              jsonb_array_length(t.participants) AS size
         FROM message_threads t, jsonb_array_elements(t.participants) p
        WHERE t.tenant_id = $1
          AND ($2::text IS NULL OR t.connector = $2)
          AND coalesce(p->>'name', '') <> ''
          AND p->>'name' NOT IN ('You', 'you')
        LIMIT 400`,
      [tenantId, connector],
    ).catch(() => ({ rows: [] as Array<{ name: string; id: string; title: string; connector: string; size: number }> }));

    // Highest score wins, then the smaller thread. Taking the first small match
    // picked an unrelated chat and reported "no messages" for a person who was
    // right there in the data.
    let best: { id: string; title: string; connector: string; size: number } | null = null;
    let bestScore = 0;
    for (const term of terms) {
      for (const row of peers.rows) {
        const sc = nameScore(term, String(row.name));
        if (sc < NAME_MATCH) continue;
        if (sc > bestScore || (sc === bestScore && (!best || row.size < best.size))) {
          best = row;
          bestScore = sc;
        }
      }
    }
    if (best) return { id: best.id, title: best.title, connector: best.connector };

    if (byParticipant.rows.length) {
      return byParticipant.rows[0] as { id: string; title: string; connector: string };
    }
  }

  // No name: let the caller pick by recency, which needs the direction.
  return null;
}

/** The thread holding the most recent message in a given direction. */
async function latestThreadFor(
  tenantId: string,
  direction: 'in' | 'out' | null,
  connector: string | null = null,
): Promise<{ id: string; title: string; connector: string } | null> {
  const res = await queryAs<{ id: string; title: string; connector: string }>(
    tenantId,
    `SELECT t.id::text AS id, coalesce(t.title, 'conversation') AS title,
            coalesce(t.connector, 'whatsapp') AS connector
       FROM messages m
       JOIN message_threads t ON t.id = m.thread_id AND t.tenant_id = m.tenant_id
      WHERE m.tenant_id = $1
        AND ($2::text IS NULL OR m.direction = $2)
        AND ($3::text IS NULL OR m.connector = $3)
      ORDER BY m.occurred_at DESC NULLS LAST
      LIMIT 1`,
    [tenantId, direction, connector],
  ).catch(() => ({ rows: [] as { id: string; title: string; connector: string }[] }));
  return (res.rows[0] as { id: string; title: string; connector: string } | undefined) ?? null;
}

export async function chatLookup(
  tenantId: string,
  question: string,
  opts: { limit?: number } = {},
): Promise<ChatLookupResult | null> {
  const direction = chatDirection(question);
  // "the last email" and "the last message" are different questions.
  const asksMail = /\b(email|emails|mail|mails|inbox|gmail)\b/i.test(question);
  const asksWa = /\b(whatsapp|whatsap|chat|chats|text|texts)\b/i.test(question);
  const conn = asksMail && !asksWa ? 'gmail' : asksWa && !asksMail ? 'whatsapp' : null;
  const resolved = await resolveThread(tenantId, question, conn);
  let thread = resolved;
  if (!thread) {
    // Falling back to "the most recent thread" is only honest when the question
    // names nobody. After a failed name match it produced an answer about a
    // completely different person, formatted as if it were the reply.
    // Any content word the engine could not place is a reason NOT to default to
    // the newest thread: "what did zzqqxx send me" was answered from a stranger's
    // chat, because a name nobody recognised was treated as no name at all.
    const unresolved = questionTokens(question);
    const namesSomeone = await questionNamesPerson(tenantId, question).catch(() => false);
    if (namesSomeone || unresolved.length > 0) return null;
    thread = await latestThreadFor(tenantId, direction === 'both' ? null : direction, conn);
  }
  if (!thread) return null;
  const limit = Math.min(Math.max(opts.limit ?? 5, 1), 20);

  const fetchThread = async (dir: 'in' | 'out' | null) => queryAs<ChatHit>(
    tenantId,
    `SELECT m.id::text            AS id,
            m.connector           AS connector,
            m.thread_id::text     AS thread_id,
            t.title               AS thread_title,
            coalesce(nullif(m.sender_name, ''), m.sender_address) AS sender,
            m.occurred_at::text   AS occurred_at,
            m.subject             AS subject,
            coalesce(nullif(m.body_text, ''), m.snippet, '')      AS body,
            m.direction           AS direction
       FROM messages m
       LEFT JOIN message_threads t ON t.id = m.thread_id AND t.tenant_id = m.tenant_id
      WHERE m.tenant_id = $1
        AND m.thread_id = $2::uuid
        AND ($3::text IS NULL OR m.direction = $3)
      ORDER BY m.occurred_at DESC NULLS LAST
      LIMIT ${limit}`,
    [tenantId, thread.id, dir],
  ).catch(() => ({ rows: [] as ChatHit[] }));

  let res = await fetchThread(direction === 'both' ? null : direction);
  // A thread can be all inbound (a broadcast) or all outbound. Rather than
  // returning nothing, show what the thread does contain.
  if (!res.rows.length && direction !== 'both') res = await fetchThread(null);

  if (!res.rows.length) return null;
  return {
    thread_id: thread.id,
    thread_title: thread.title,
    connector: res.rows[0]?.connector || thread.connector,
    direction,
    messages: res.rows.map((r) => ({ ...r, body: clamp(r.body, 900) })),
  };
}

/** One message that carried a file, with the file's name and the thread it came from. */
export interface ChatAttachment {
  thread_id: string;
  thread_title: string;
  sender: string | null;
  direction: string | null;
  occurred_at: string | null;
  names: string[];
  body: string;
  /** Set when the same filename is ALSO in the indexed corpus, so its content is readable. */
  document_id: string | null;
}

/**
 * Files shared inside a person's chats (or one named chat), optionally in a date window.
 *
 * Two limits shape this. WhatsApp attachments are stored as a NAME and a message, never
 * as file bytes, so the assistant can say what was sent and when — it cannot open the
 * attachment. Where the same filename is separately indexed (the user also has the file
 * on disk), `document_id` is filled and the content becomes answerable.
 */
export async function chatAttachments(
  tenantId: string,
  opts: { hint?: string | null; scope?: DateScope | null; connectors?: string[] | null; documentsOnly?: boolean; strict?: boolean; limit?: number },
): Promise<{ threads: { title: string; id: string }[]; files: ChatAttachment[] }> {
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 60);
  const connectors = opts.connectors?.length ? opts.connectors : ['whatsapp', 'gmail'];
  const terms = chatTerms(opts.hint ?? '').slice(0, 6);

  let threadIds: string[] = [];
  let threads: { title: string; id: string }[] = [];

  if (terms.length) {
    // 1. A chat NAMED like the question ("Nelabs Daily Work Updates"). Matching ANY
    //    term is too loose — 'nelabs' alone pulls in every other NeLabs chat — so
    //    rank titles by how many of the terms they contain and keep the best.
    const byTitleRaw = await queryAs<{ id: string; title: string }>(
      tenantId,
      `SELECT t.id::text AS id, coalesce(t.title, 'conversation') AS title
         FROM message_threads t
        WHERE t.tenant_id = $1
          AND t.connector = ANY($2::text[])
          AND t.title ILIKE ANY($3::text[])
        ORDER BY t.updated_at DESC NULLS LAST
        LIMIT 40`,
      [tenantId, connectors, terms.map((t) => `%${t}%`)],
    ).catch(() => ({ rows: [] as { id: string; title: string }[] }));

    const scored = byTitleRaw.rows.map((r) => {
      const lower = r.title.toLowerCase();
      const score = terms.filter((t) => lower.includes(t.toLowerCase())).length;
      return { ...r, score };
    });
    const best = scored.reduce((m, r) => Math.max(m, r.score), 0);
    const need = Math.max(2, Math.ceil(terms.length / 2));
    const titleHits = best >= need ? scored.filter((r) => r.score === best) : [];

    // 2. Otherwise a chat where that PERSON actually speaks. Mentioning a name in
    //    someone else's message does not make it their chat.
    const bySender = titleHits.length ? { rows: [] as { id: string; title: string }[] } : await queryAs<{ id: string; title: string }>(
      tenantId,
      `SELECT DISTINCT t.id::text AS id, coalesce(t.title, 'conversation') AS title
         FROM message_threads t
         JOIN messages m ON m.thread_id = t.id AND m.tenant_id = t.tenant_id
        WHERE t.tenant_id = $1
          AND t.connector = ANY($2::text[])
          AND m.sender_name ILIKE ANY($3::text[])
        ORDER BY 2
        LIMIT 12`,
      [tenantId, connectors, terms.map((t) => `%${t}%`)],
    ).catch(() => ({ rows: [] as { id: string; title: string }[] }));

    threads = titleHits.length ? titleHits : bySender.rows;
    threadIds = threads.map((r) => r.id);
    // Named person/chat with no matching thread is a real "nothing there".
    // A generic "what files came this month" must fall through to ALL chats.
    if (!threadIds.length && opts.strict) return { threads: [], files: [] };
  }

  const scope = opts.scope ?? null;
  const rows = await queryAs<ChatAttachment>(
    tenantId,
    `SELECT m.thread_id::text AS thread_id,
            coalesce(t.title, 'conversation') AS thread_title,
            coalesce(nullif(m.sender_name, ''), m.sender_address) AS sender,
            m.direction,
            m.occurred_at::text AS occurred_at,
            m.attachment_names AS names,
            coalesce(nullif(m.body_text, ''), m.snippet, '') AS body,
            (SELECT d.id::text FROM documents d
              WHERE d.tenant_id = m.tenant_id AND d.status = 'indexed'
                AND d.connector <> 'whatsapp'
                AND (d.title ILIKE '%' || COALESCE(m.attachment_names[1], '') || '%')
              ORDER BY d.updated_at DESC LIMIT 1) AS document_id
       FROM messages m
       LEFT JOIN message_threads t ON t.id = m.thread_id AND t.tenant_id = m.tenant_id
      WHERE m.tenant_id = $1
        AND m.connector = ANY($2::text[])
        AND (cardinality(m.attachment_names) > 0)
        AND ($3::uuid[] IS NULL OR m.thread_id = ANY($3::uuid[]))
        AND ($4::timestamptz IS NULL OR m.occurred_at >= $4::timestamptz)
        AND ($5::timestamptz IS NULL OR m.occurred_at < $5::timestamptz)
        ${opts.documentsOnly
          ? `AND NOT (m.attachment_names <@ ARRAY['photo','video','voice note','sticker']::text[])
             AND m.attachment_names[1] !~* '^(photo|video|voice note|sticker|image)[0-9-]*\\.?[a-z]*$'`
          : ''}
      ORDER BY m.occurred_at DESC NULLS LAST
      LIMIT ${limit}`,
    [
      tenantId,
      connectors,
      threadIds.length ? threadIds : null,
      scope ? scope.from.toISOString() : null,
      scope ? scope.to.toISOString() : null,
    ],
  ).catch(() => ({ rows: [] as ChatAttachment[] }));

  return { threads, files: rows.rows };
}

/**
 * The messages around a hit, in the order they were sent.
 *
 * A chat is a conversation, not a bag of lines: "what did they discuss?" cannot
 * be answered from eight messages picked for keyword overlap. This returns the
 * run of messages leading up to the best hit so the model sees the actual
 * exchange, with each line labelled by speaker.
 */
export async function threadWindow(
  tenantId: string,
  threadId: string,
  aroundIso: string | null,
  limit = 30,
): Promise<ChatHit[]> {
  const anchor = aroundIso && !Number.isNaN(Date.parse(aroundIso)) ? aroundIso : null;
  const res = await queryAs<ChatHit>(
    tenantId,
    `SELECT m.id::text            AS id,
            m.connector           AS connector,
            m.thread_id::text     AS thread_id,
            t.title               AS thread_title,
            coalesce(nullif(m.sender_name, ''), m.sender_address) AS sender,
            m.occurred_at::text   AS occurred_at,
            m.subject             AS subject,
            coalesce(nullif(m.body_text, ''), m.snippet, '')      AS body
       FROM messages m
       LEFT JOIN message_threads t ON t.id = m.thread_id AND t.tenant_id = m.tenant_id
      WHERE m.tenant_id = $1
        AND m.thread_id = $2::uuid
        AND ($3::timestamptz IS NULL OR m.occurred_at <= $3::timestamptz + interval '2 hours')
      ORDER BY m.occurred_at DESC NULLS LAST
      LIMIT ${Math.min(Math.max(limit, 4), 60)}`,
    [tenantId, threadId, anchor],
  );
  return res.rows.reverse().map((r) => ({
    ...r,
    body: clamp(r.body, 1200),
    subject: r.subject ? clamp(r.subject, 180) : null,
  }));
}
