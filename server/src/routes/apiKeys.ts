/**
 * API key management and the machine-readable contract.
 *
 * These routes are for the signed-in owner managing their own keys. The keys
 * themselves are consumed by external callers through the normal endpoints —
 * `attachRequestContext` turns `Authorization: Bearer sk_live_…` into the same
 * identity a session cookie would produce, so nothing else had to change.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireSession, requireAdmin } from '../middleware/requestContext.js';
import { readSession } from '../services/session.js';
import { issueKey, listKeys, revokeKey, updateKey, usageForKey, activityForTenant, ALL_SCOPES } from '../services/apiKeys.js';
import { config } from '../config.js';

// The address an outside caller should use. Set PUBLIC_BASE_URL to the
// published origin (https://api.searchink.in); the loopback address stays in
// the spec as a second server so a local client can point at either.
const BASE = (process.env.PUBLIC_BASE_URL ?? `http://127.0.0.1:${config.PORT}`).replace(/\/+$/, '');
const LOCAL = `http://127.0.0.1:${config.PORT}`;

export async function apiKeyRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/v1/api-keys', { preHandler: requireSession }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    return { keys: await listKeys(user.tenantId), scopes_available: ALL_SCOPES };
  });

  app.post('/api/v1/api-keys', { preHandler: [requireSession, requireAdmin] }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const body = z.object({
      name: z.string().min(1).max(80),
      scopes: z.array(z.string()).optional(),
      expires_in_days: z.coerce.number().int().min(1).max(3650).optional(),
      monthly_quota: z.coerce.number().int().min(1).max(1000000).optional(),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: 'name is required' });

    const issued = await issueKey(user.tenantId, user.userId, body.data.name, {
      scopes: body.data.scopes,
      expiresInDays: body.data.expires_in_days,
      monthlyQuota: body.data.monthly_quota,
    });
    return {
      ...issued,
      // Said plainly in the response so a client cannot pretend it was recoverable.
      note: 'Copy this key now. Only a hash is stored, so it cannot be shown again.',
    };
  });

  app.delete('/api/v1/api-keys/:id', { preHandler: [requireSession, requireAdmin] }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };
    const ok = await revokeKey(user.tenantId, id);
    if (!ok) return reply.code(404).send({ error: 'not_found' });
    return { ok: true };
  });

  /**
   * Change a key without breaking the client using it.
   *
   * Narrowing scopes is the action people avoid when it costs a reissue, so
   * making it possible here is a security measure as much as a convenience.
   */
  app.patch('/api/v1/api-keys/:id', { preHandler: [requireSession, requireAdmin] }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };

    const body = z.object({
      name: z.string().min(1).max(80).optional(),
      scopes: z.array(z.string()).optional(),
      // null clears the expiry; a number sets one from now.
      expires_in_days: z.union([z.coerce.number().int().min(1).max(3650), z.null()]).optional(),
    }).safeParse(req.body ?? {});
    if (!body.success) return reply.code(400).send({ error: 'invalid_request', detail: body.error.issues[0]?.message });

    if (body.data.scopes) {
      const unknownScopes = body.data.scopes.filter((s) => !(ALL_SCOPES as readonly string[]).includes(s));
      if (unknownScopes.length) {
        return reply.code(400).send({ error: 'unknown_scope', detail: `Not a scope: ${unknownScopes.join(', ')}`, scopes_available: ALL_SCOPES });
      }
    }

    const updated = await updateKey(user.tenantId, id, body.data);
    if (!updated) return reply.code(404).send({ error: 'not_found', detail: 'No such active key, or nothing to change.' });
    return { key: updated };
  });

  /** What one key has actually done — the question an audit trail has to answer. */
  app.get('/api/v1/api-keys/:id/usage', { preHandler: requireSession }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const { id } = req.params as { id: string };
    const days = Number((req.query as { days?: string }).days ?? 7);
    const keys = await listKeys(user.tenantId);
    if (!keys.some((k) => k.id === id)) return reply.code(404).send({ error: 'not_found' });
    return { days, ...(await usageForKey(user.tenantId, id, days)) };
  });

  /**
   * Who has been using the API, from which key, and what it cost.
   * This is the view that makes the API trackable inside the product.
   */
  app.get('/api/v1/api-activity', { preHandler: requireSession }, async (req, reply) => {
    const user = readSession(req);
    if (!user) return reply.code(401).send({ error: 'unauthenticated' });
    const days = Number((req.query as { days?: string }).days ?? 7);
    const data = await activityForTenant(user.tenantId, days);
    return { days, ...data };
  });

  /**
   * What an external agent needs to know, without a session: the shape of the
   * call. Deliberately public — it documents an interface, and reveals nothing
   * about the tenant.
   */
  app.get('/api/v1/agent', async () => ({
    name: 'SearchInk Context API',
    version: '1',
    description:
      'Ask a question over your connected sources and receive the answer with the documents it came from.',
    auth: {
      scheme: 'Bearer',
      header: 'Authorization: Bearer sk_live_…  (or x-api-key)',
      scopes: ALL_SCOPES,
      notes: [
        'A key inherits its owner\'s permissions: it can only read what that person may read.',
        'Requests are limited per key per minute; the response carries x-ratelimit-remaining.',
        'A key may be issued for a subset of scopes and with an expiry date.',
      ],
    },
    endpoints: {
      ask: {
        method: 'POST', path: '/api/v1/ask', scope: 'ask',
        body: { question: 'string', conversation_id: 'optional string' },
        returns: {
          answer: 'string',
          key_points: 'string[]',
          evidence: 'array of {document_id, title, connector, kind, snippet}',
        },
      },
      search: { method: 'GET', path: '/api/v1/search?q=…&limit=10', scope: 'search' },
      context: { method: 'GET', path: '/api/v1/context?subject=…', scope: 'context' },
      departments: { method: 'GET', path: '/api/v1/departments', scope: 'departments' },
      openapi: { method: 'GET', path: '/api/v1/openapi.json' },
    },
    errors: {
      401: 'missing, unknown, revoked or expired key',
      403: 'the key lacks the scope this endpoint needs',
      429: 'rate limit reached; honour retry-after',
    },
    example: {
      curl: `curl -X POST ${BASE}/api/v1/ask -H "Authorization: Bearer sk_live_..." -H "content-type: application/json" -d '{"question":"what did we agree with NeLabs?"}'`,
    },
  }));

  /** The contract itself, so a client can be generated instead of hand-written. */
  app.get('/api/v1/openapi.json', async () => openApiDocument());
}

function openApiDocument() {
  const errorSchema = {
    type: 'object',
    properties: { error: { type: 'string' }, detail: { type: 'string' } },
  };
  return {
    openapi: '3.0.3',
    info: {
      title: 'SearchInk Context API',
      version: '1',
      description:
        'Returns business context — with the documents it came from — to any AI application, '
        + 'restricted to what the calling key is allowed to read.',
    },
    servers: BASE === LOCAL ? [{ url: BASE }] : [{ url: BASE, description: 'Published API' }, { url: LOCAL, description: 'Loopback, same machine' }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'sk_live_…' },
      },
      schemas: {
        Evidence: {
          type: 'object',
          properties: {
            document_id: { type: 'string' },
            title: { type: 'string' },
            connector: { type: 'string' },
            kind: { type: 'string' },
            snippet: { type: 'string' },
          },
        },
        AskRequest: {
          type: 'object',
          required: ['question'],
          properties: {
            question: { type: 'string', minLength: 2, maxLength: 1000 },
            conversation_id: { type: 'string' },
          },
        },
        AskResponse: {
          type: 'object',
          properties: {
            answer: { type: 'string' },
            key_points: { type: 'array', items: { type: 'string' } },
            evidence: { type: 'array', items: { $ref: '#/components/schemas/Evidence' } },
            conversation_id: { type: 'string' },
          },
        },
        SearchHit: {
          type: 'object',
          properties: {
            document_id: { type: 'string' },
            title: { type: 'string' },
            source: { type: 'string', description: 'The connector the document came from' },
            path_segments: { type: 'array', items: { type: 'string' } },
            content_hash: { type: 'string' },
            snippet: { type: 'string', description: 'The passage that matched' },
            doc_kind: { type: 'string', description: 'document, message, contract, and so on' },
            language: { type: 'string' },
            word_count: { type: 'integer' },
            page_count: { type: 'integer' },
            author: { type: 'string', nullable: true },
            modified_at: { type: 'string', format: 'date-time' },
            permission_level: { type: 'string', nullable: true },
            score: { type: 'number', description: 'Hybrid relevance score; higher is better' },
            coverage: { type: 'number', description: 'How much of the query the passage covers, 0–1' },
          },
        },
        SearchResponse: {
          type: 'object',
          properties: {
            refused: { type: 'boolean', description: 'True when the engine declined to search' },
            reason: { type: 'string', nullable: true },
            intent: { type: 'string', description: 'What the engine took the query to be about, e.g. files or chat' },
            hits: { type: 'array', items: { $ref: '#/components/schemas/SearchHit' } },
            diagnostics: {
              type: 'object',
              properties: { candidates: { type: 'integer' }, took_ms: { type: 'integer' } },
            },
          },
        },
        ContextResponse: {
          type: 'object',
          properties: {
            subject: { type: 'string' },
            counts: {
              type: 'object',
              properties: {
                documents: { type: 'integer' },
                messages: { type: 'integer' },
                conversations: { type: 'integer' },
                turns: { type: 'integer' },
              },
            },
            summary: { type: 'string', description: 'Prose summary of what the documents say' },
            summary_model: { type: 'string', description: 'Which model wrote the summary' },
            enough_to_summarise: { type: 'boolean' },
            documents: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  title: { type: 'string' },
                  connector: { type: 'string' },
                  path: { type: 'string' },
                  doc_kind: { type: 'string' },
                  snippet: { type: 'string' },
                  modified_at: { type: 'string', format: 'date-time' },
                },
              },
            },
            messages: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  from: { type: 'string' },
                  at: { type: 'string', format: 'date-time' },
                  text: { type: 'string' },
                },
              },
            },
            conversations: { type: 'array', items: { type: 'object' } },
          },
        },
        DocumentResponse: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            path: { type: 'string' },
            connector: { type: 'string' },
            mime_type: { type: 'string' },
            status: { type: 'string' },
            chunk_count: { type: 'integer' },
            body: { type: 'string', description: 'The window of text starting at `offset`' },
            offset: { type: 'integer' },
            max_chars: { type: 'integer' },
            total_chars: { type: 'integer', description: 'Length of the whole document' },
            truncated: { type: 'boolean', description: 'True when more text follows this window' },
            next_offset: { type: 'integer', nullable: true, description: 'Pass as `offset` for the next window' },
            sections: {
              type: 'array',
              description: 'Present only on an untruncated read',
              items: {
                type: 'object',
                properties: {
                  ordinal: { type: 'integer' },
                  label: { type: 'string' },
                  text: { type: 'string' },
                },
              },
            },
          },
        },
        Error: errorSchema,
      },
    },
    paths: {
      '/api/v1/ask': {
        post: {
          operationId: 'askQuestion',
          summary: 'Ask a question over the indexed sources',
          description: 'Requires the "ask" scope.',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/AskRequest' } } },
          },
          responses: {
            '200': {
              description: 'Answer with the evidence behind it',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/AskResponse' } } },
            },
            '401': { description: 'Missing or invalid key', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '403': { description: 'Key lacks the ask scope', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '429': { description: 'Rate limited', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      '/api/v1/search': {
        get: {
          operationId: 'searchDocuments',
          summary: 'Keyword and semantic search over the index',
          description: 'Requires the "search" scope.',
          parameters: [
            { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 } },
            { name: 'sources', in: 'query', required: false, description: 'Restrict to these connectors', schema: { type: 'array', items: { type: 'string' } } },
            { name: 'source_kind', in: 'query', required: false, schema: { type: 'string', enum: ['all', 'local', 'drive'] } },
          ],
          responses: {
            '200': {
              description: 'Ranked hits with their source documents',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/SearchResponse' } } },
            },
            '401': { description: 'Missing or invalid key', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '403': { description: 'Key lacks the search scope', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '429': { description: 'Rate limited', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      '/api/v1/context': {
        get: {
          operationId: 'assembleContext',
          summary: 'Everything known about one subject, assembled',
          description: 'Requires the "context" scope.',
          parameters: [
            { name: 'subject', in: 'query', required: true, schema: { type: 'string', minLength: 2 } },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 30 } },
          ],
          responses: {
            '200': {
              description: 'Documents, messages and a written summary',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/ContextResponse' } } },
            },
          },
        },
      },
      '/api/v1/changes': {
        get: {
          operationId: 'listChanges',
          summary: 'What changed in the corpus',
          description: 'Requires the "changes" scope.',
          parameters: [
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } },
          ],
          responses: { '200': { description: 'Change records with the documents they touch' } },
        },
      },
      '/api/v1/graph/related': {
        get: {
          operationId: 'relatedEntities',
          summary: 'Entities related to one',
          description: 'Requires the "graph" scope.',
          parameters: [{ name: 'document_id', in: 'query', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'Related entities and the documents that connect them' } },
        },
      },
      '/api/v1/media/{id}': {
        get: {
          operationId: 'getMedia',
          summary: 'Media metadata and keyframes',
          description: 'Requires the "media" scope.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'Media record' } },
        },
      },
      '/api/v1/meetings': {
        get: {
          operationId: 'listMeetings',
          summary: 'Meeting records',
          description: 'Requires the "meetings" scope.',
          responses: { '200': { description: 'Meetings with their actions' } },
        },
      },
      '/api/v1/conversations': {
        get: {
          operationId: 'listConversations',
          summary: 'Mail and chat conversations',
          description: 'Requires the "conversations" scope.',
          responses: { '200': { description: 'Conversation list' } },
        },
      },
      '/api/v1/sources': {
        get: {
          operationId: 'listSources',
          summary: 'Connected sources with counts',
          description: 'Requires the "sources" scope.',
          responses: { '200': { description: 'Local folders, Drive and connectors' } },
        },
      },
      '/api/v1/generate': {
        post: {
          operationId: 'generateDocument',
          summary: 'Create a document from supplied text',
          description: 'Requires the "write" scope, which is not granted by default.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['title', 'body'],
                  properties: {
                    title: { type: 'string' },
                    body: { type: 'string' },
                    format: { type: 'string', enum: ['docx', 'xlsx', 'csv', 'md', 'txt', 'html'] },
                  },
                },
              },
            },
          },
          responses: {
            '200': { description: 'The document that was created' },
            '403': { description: 'Key lacks the write scope' },
          },
        },
      },
      '/api/v1/ask/async': {
        post: {
          operationId: 'askQuestionAsync',
          summary: 'Submit a question as a job',
          description: 'Requires the "ask" scope. Returns immediately; poll the job or supply a callback URL.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['question'],
                  properties: {
                    question: { type: 'string', minLength: 2, maxLength: 1000 },
                    callback_url: { type: 'string', format: 'uri' },
                  },
                },
              },
            },
          },
          responses: {
            '202': { description: 'Job accepted, with the id to poll' },
            '401': { description: 'Missing or invalid key' },
            '403': { description: 'Key lacks the ask scope' },
            '429': { description: 'Rate limited or monthly quota exhausted' },
          },
        },
      },
      '/api/v1/jobs/{id}': {
        get: {
          operationId: 'getJob',
          summary: 'Fetch a submitted job',
          description: 'Requires the "ask" scope.',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: {
            '200': { description: 'Status, and the answer and evidence once done' },
            '404': { description: 'No such job in this workspace' },
          },
        },
      },
      '/api/v1/documents/{document_id}': {
        get: {
          operationId: 'getDocument',
          summary: 'Read one document and its extracted text',
          description:
            'Requires the "documents" scope. The body is returned as a window: pass max_chars '
            + 'and offset to walk a long document, and follow next_offset while truncated is true.',
          parameters: [
            { name: 'document_id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'max_chars', in: 'query', required: false, description: 'Window size, 1000–200000. Default 20000.',
              schema: { type: 'integer', minimum: 1000, maximum: 200000, default: 20000 } },
            { name: 'offset', in: 'query', required: false, description: 'Characters to skip.',
              schema: { type: 'integer', minimum: 0, default: 0 } },
            { name: 'fields', in: 'query', required: false, description: 'Set to "glance" for metadata and a 400-character preview only.',
              schema: { type: 'string', enum: ['full', 'glance'] } },
          ],
          responses: {
            '200': {
              description: 'Document metadata and a window of body text',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/DocumentResponse' } } },
            },
            '403': { description: 'Key lacks the documents scope', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
            '404': { description: 'No such document in this workspace', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
          },
        },
      },
      '/api/v1/departments': {
        get: {
          operationId: 'listDepartments',
          summary: 'Departments and their document counts',
          description: 'Requires the "departments" scope.',
          responses: { '200': { description: 'Department list' } },
        },
      },
      '/api/v1/agent': {
        get: { operationId: 'getAgentInfo', summary: 'Public description of this API', security: [], responses: { '200': { description: 'Interface summary' } } },
      },
      '/api/v1/openapi.json': {
        get: { operationId: 'getOpenApi', summary: 'This document', security: [], responses: { '200': { description: 'OpenAPI 3.0 schema' } } },
      },
    },
  };
}
