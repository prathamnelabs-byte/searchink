/**
 * MCP over HTTP — the surface that ChatGPT Apps, Claude connectors and any
 * other MCP-speaking client attaches to.
 *
 * The stdio server in packaging/llm-integration is for clients that run a local
 * process (Hermes, Claude Desktop, Cursor). A hosted client cannot start a
 * process on this machine, so it needs a URL. This is that URL.
 *
 * Everything is a thin translation layer: a tool call becomes a call to the
 * REST endpoint this server already exposes, carrying the caller's own key, so
 * permissions, rate limits, quota and the audit trail all behave exactly as
 * they do for a direct HTTP caller. No retrieval logic is duplicated here.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';

const PROTOCOL_VERSION = '2025-06-18';
const SUPPORTED = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const MAX_BODY = 12000;

interface JsonRpc {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: 'searchink_search',
    description:
      'Search the workspace. Returns ranked documents with a short excerpt. Use this first when you need to know whether the business has information about something.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for. Short and specific works better than a full sentence.' },
        limit: { type: 'integer', minimum: 1, maximum: 25, description: 'How many results. Default 10.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'searchink_context',
    description:
      'Everything the workspace knows about one subject — a person, company or project — including documents, conversations and a written summary. Use when a question is about one named entity.',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', description: 'A person, company or project name.' },
        limit: { type: 'integer', minimum: 1, maximum: 25, description: 'How many documents. Default 10.' },
      },
      required: ['subject'],
    },
  },
  {
    name: 'searchink_read_document',
    description:
      'Read one document in full, including text extracted from PDF, Word, email and spreadsheets. Use after search when the excerpt is not enough to answer.',
    inputSchema: {
      type: 'object',
      properties: {
        document_id: { type: 'string', description: 'The document_id from a search or context result.' },
      },
      required: ['document_id'],
    },
  },
  {
    name: 'searchink_departments',
    description: 'List the departments in this workspace with document counts. Use to orient yourself before searching.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'searchink_ask',
    description:
      'Ask the engine\'s own answering model and get an answer with evidence. Prefer searchink_search plus searchink_read_document when you have a model of your own — an answer routed through two models reads worse than one you write yourself.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The question to answer from workspace documents.' },
      },
      required: ['question'],
    },
  },
];

const REQUIRED_SCOPE: Record<string, string> = {
  searchink_search: 'search',
  searchink_context: 'context',
  searchink_read_document: 'documents',
  searchink_departments: 'departments',
  searchink_ask: 'ask',
};

async function internal(
  req: FastifyRequest,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<{ status: number; json: unknown }> {
  const auth = (req.headers.authorization as string | undefined)
    || (req.apiKeySecret ? `Bearer ${req.apiKeySecret}` : '');
  const res = await fetch(`http://127.0.0.1:${config.PORT}${path}`, {
    method,
    headers: { authorization: auth, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, MAX_BODY) };
  }
  return { status: res.status, json };
}

function trim(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > MAX_BODY ? text.slice(0, MAX_BODY) + '\n…[truncated]' : text;
}

/**
 * The documents behind a result, as a plain trailing block.
 *
 * A model given only JSON cites nothing, because nothing in the payload reads
 * like a citation. Restating the titles at the end — as text it can copy — is
 * what makes "where did this come from?" answerable in the reply itself rather
 * than only in the tool log.
 */
function sourcesBlock(payload: unknown): string {
  const p = payload as Record<string, unknown> | null;
  if (!p) return '';

  // A graph hit carries an artifact number where a document id would be; only a
  // uuid is worth printing as an identifier.
  const looksLikeId = (v: unknown): v is string =>
    typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

  const rows: Array<{ title: string; source?: string; id?: string }> = [];
  const push = (title: unknown, source: unknown, id: unknown) => {
    if (typeof title !== 'string' || !title.trim()) return;
    if (rows.some((r) => r.title === title)) return;
    rows.push({
      title: title.trim(),
      source: typeof source === 'string' ? source : undefined,
      id: typeof id === 'string' ? id : undefined,
    });
  };

  for (const key of ['evidence', 'documents', 'hits'] as const) {
    const list = p[key];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const h = item as Record<string, unknown>;
      const candidate = h.document_id ?? h.id;
      push(h.title, h.connector ?? h.source, looksLikeId(candidate) ? candidate : undefined);
    }
  }
  if (rows.length === 0 && typeof p.title === 'string') {
    push(p.title, p.connector ?? p.source, p.id ?? p.document_id);
  }
  if (rows.length === 0) return '';

  const shown = rows.slice(0, 8);
  const lines = shown.map((r, i) => {
    const meta = [r.source, r.id].filter(Boolean).join(' — ');
    return `${i + 1}. ${r.title}${meta ? ` — ${meta}` : ''}`;
  });
  const more = rows.length > shown.length ? `\n…and ${rows.length - shown.length} more` : '';
  return `\n\n---\nSources (${rows.length}):\n${lines.join('\n')}${more}`;
}

async function callTool(req: FastifyRequest, name: string, args: Record<string, unknown>) {
  const scope = REQUIRED_SCOPE[name];
  if (!scope) {
    return { isError: true, text: `Unknown tool: ${name}` };
  }
  const held = req.apiKey?.scopes ?? [];
  if (!held.includes(scope)) {
    return {
      isError: true,
      text: `This key does not carry the "${scope}" scope, which ${name} requires. Scopes held: ${held.join(', ') || 'none'}.`,
    };
  }

  const q = (k: string) => String(args[k] ?? '');
  const n = (k: string) => (args[k] === undefined ? '' : String(args[k]));

  let result: { status: number; json: unknown };
  switch (name) {
    case 'searchink_search': {
      const limit = n('limit') || '10';
      result = await internal(req, 'GET', `/api/v1/search?q=${encodeURIComponent(q('query'))}&limit=${limit}`);
      break;
    }
    case 'searchink_context': {
      const limit = n('limit') || '10';
      result = await internal(req, 'GET', `/api/v1/context?subject=${encodeURIComponent(q('subject'))}&limit=${limit}`);
      break;
    }
    case 'searchink_read_document':
      result = await internal(req, 'GET', `/api/v1/documents/${encodeURIComponent(q('document_id'))}`);
      break;
    case 'searchink_departments':
      result = await internal(req, 'GET', '/api/v1/departments');
      break;
    case 'searchink_ask':
      result = await internal(req, 'POST', '/api/v1/ask', { question: q('question') });
      break;
    default:
      return { isError: true, text: `Unknown tool: ${name}` };
  }

  if (result.status >= 400) {
    return { isError: true, text: `SearchInk returned ${result.status}: ${trim(result.json)}` };
  }
  // Every successful call ends with the documents it used, so an answer built
  // from this result can cite them without a second lookup.
  return { isError: false, text: trim(result.json) + sourcesBlock(result.json) };
}

function rpc(id: JsonRpc['id'], result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function rpcError(id: JsonRpc['id'], code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

export async function mcpHttpRoutes(app: FastifyInstance): Promise<void> {
  // ChatGPT probes the endpoint with GET before attaching; answering with a
  // short description is friendlier than a 404 in its connection dialog.
  app.get('/api/v1/mcp', async (_req, reply: FastifyReply) => {
    return reply.send({
      name: 'SearchInk',
      transport: 'streamable-http',
      protocolVersion: PROTOCOL_VERSION,
      note: 'POST JSON-RPC 2.0 here with an Authorization: Bearer <key> header.',
    });
  });

  app.post('/api/v1/mcp', async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.apiKey) {
      return reply.code(401).send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32001, message: 'Missing API key. Send Authorization: Bearer sk_live_…' },
      });
    }

    const payload = req.body as JsonRpc | JsonRpc[];
    const messages = Array.isArray(payload) ? payload : [payload];
    const answers: unknown[] = [];

    for (const msg of messages) {
      const method = msg.method ?? '';
      const id = msg.id;

      if (method === 'initialize') {
        const asked = String((msg.params?.protocolVersion as string) ?? PROTOCOL_VERSION);
        answers.push(
          rpc(id, {
            protocolVersion: SUPPORTED.has(asked) ? asked : PROTOCOL_VERSION,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'searchink', version: '1.0.0' },
            instructions:
              'SearchInk holds this business\'s documents, mail and records. Call searchink_search first, '
              + 'then searchink_read_document for the documents that matter, and write the answer yourself '
              + 'citing the titles you read. Every result ends with a "Sources" list — end your answer with '
              + 'that list, naming the documents you actually used.',
          }),
        );
        continue;
      }

      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        continue; // notifications take no reply
      }

      if (method === 'ping') {
        answers.push(rpc(id, {}));
        continue;
      }

      if (method === 'tools/list') {
        answers.push(rpc(id, { tools: TOOLS }));
        continue;
      }

      if (method === 'tools/call') {
        const name = String(msg.params?.name ?? '');
        const args = (msg.params?.arguments as Record<string, unknown>) ?? {};
        const out = await callTool(req, name, args);
        answers.push(
          rpc(id, {
            content: [{ type: 'text', text: out.text }],
            isError: out.isError,
          }),
        );
        continue;
      }

      if (id !== undefined && id !== null) {
        answers.push(rpcError(id, -32601, `Method not found: ${method}`));
      }
    }

    if (answers.length === 0) {
      return reply.code(202).send();
    }
    return reply
      .code(200)
      .header('content-type', 'application/json')
      .send(Array.isArray(payload) ? answers : answers[0]);
  });
}
