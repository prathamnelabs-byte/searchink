/**
 * What a key is allowed to do, how often, and a record of what it did.
 *
 * Runs immediately after `attachRequestContext`, so `req.apiKey` is only set when
 * the caller authenticated with a key. Browser sessions are untouched: they are
 * governed by roles and permissions, not by API scopes, and charging them against
 * an API rate limit would throttle a person clicking around.
 *
 * Keys are held to an allowlist. Anything not on it is closed to them, even
 * though `requireSession` would happily let a key through — a key issued for
 * search must not reach roles, settings, sources or the filesystem just because
 * the user who created it can.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { recordCall } from '../services/apiKeys.js';
import { consumeRate, monthToDateCalls } from '../services/apiLimits.js';

const LIMIT = Math.max(1, Number(process.env.API_RATE_LIMIT_PER_MIN ?? 60));

/**
 * The Context API surface, and the scope each path needs.
 *
 * `method` is part of the rule: GET /changes reads the history, POST /changes
 * writes one, and they must not share a gate. `scope: null` means "reachable with
 * any valid key" — identity only.
 */
const ALLOWLIST: Array<{ method?: string; re: RegExp; scope: string | null }> = [
  // ---- retrieval
  { re: /^\/api\/v1\/ask$/, scope: 'ask' },
  { re: /^\/api\/v1\/ask\/async$/, scope: 'ask' },
  { re: /^\/api\/v1\/ask\/stream$/, scope: 'ask' },
  { re: /^\/api\/v1\/jobs\/[^/]+$/, scope: 'ask' },
  { re: /^\/api\/v1\/search$/, scope: 'search' },
  { re: /^\/api\/v1\/context$/, scope: 'context' },
  { re: /^\/api\/v1\/analytics$/, scope: 'context' },
  { re: /^\/api\/v1\/documents\/[^/]+$/, scope: 'documents' },
  { re: /^\/api\/v1\/documents\/[^/]+\/(content|related|summary)$/, scope: 'documents' },
  { re: /^\/api\/v1\/departments$/, scope: 'departments' },
  { re: /^\/api\/v1\/departments\/[^/]+\/documents$/, scope: 'departments' },

  // ---- context that is still read-only
  { method: 'GET', re: /^\/api\/v1\/changes$/, scope: 'changes' },
  { method: 'GET', re: /^\/api\/v1\/changes\/[^/]+$/, scope: 'changes' },
  { method: 'GET', re: /^\/api\/v1\/graph\/related$/, scope: 'graph' },
  { method: 'GET', re: /^\/api\/v1\/graph\/status$/, scope: 'graph' },
  { method: 'GET', re: /^\/api\/v1\/media\/status$/, scope: 'media' },
  { method: 'GET', re: /^\/api\/v1\/media\/[^/]+$/, scope: 'media' },
  { method: 'GET', re: /^\/api\/v1\/media\/[^/]+\/thumb$/, scope: 'media' },
  { method: 'GET', re: /^\/api\/v1\/meetings$/, scope: 'meetings' },
  { method: 'GET', re: /^\/api\/v1\/meetings\/[^/]+$/, scope: 'meetings' },
  { method: 'GET', re: /^\/api\/v1\/conversations$/, scope: 'conversations' },
  { method: 'GET', re: /^\/api\/v1\/conversations\/[^/]+$/, scope: 'conversations' },
  { method: 'GET', re: /^\/api\/v1\/conversations\/connectors$/, scope: 'conversations' },
  { method: 'GET', re: /^\/api\/v1\/sources$/, scope: 'sources' },

  // ---- write: granted deliberately, never by default
  { method: 'POST', re: /^\/api\/v1\/generate$/, scope: 'write' },
  { method: 'PATCH', re: /^\/api\/v1\/documents\/[^/]+$/, scope: 'write' },
  { method: 'POST', re: /^\/api\/v1\/meetings\/[^/]+\/action$/, scope: 'write' },
  { method: 'POST', re: /^\/api\/v1\/deliveries$/, scope: 'write' },
  { method: 'POST', re: /^\/api\/v1\/changes$/, scope: 'write' },

  // ---- identity
  { re: /^\/api\/v1\/me$/, scope: null },

  // ---- MCP: one endpoint, many tools. The scope each tool needs is enforced
  // inside the dispatch, because a single endpoint cannot carry one scope.
  { method: 'POST', re: /^\/api\/v1\/mcp$/, scope: null },
  { method: 'GET', re: /^\/api\/v1\/mcp$/, scope: null },
];

function clientOf(req: FastifyRequest): string {
  const named = req.headers['x-searchink-client'];
  if (typeof named === 'string' && named.trim()) return named.trim().slice(0, 60);
  const ua = req.headers['user-agent'];
  if (typeof ua !== 'string' || !ua.trim()) return 'unknown';
  const first = ua.split(' ')[0]?.replace(/\//g, ' ') ?? 'unknown';
  return first.slice(0, 60);
}

function pathOf(req: FastifyRequest): string {
  return (req.raw.url ?? req.url ?? '').split('?')[0] ?? '';
}

export async function apiGuard(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const key = req.apiKey;
  if (!key) return;

  const path = pathOf(req);
  const rule = ALLOWLIST.find((r) => r.re.test(path) && (!r.method || r.method === req.method));

  // Closed by default: a key is a narrow door, not a second login.
  if (!rule) {
    reply.code(403).send({
      error: 'endpoint_not_available_to_api_keys',
      detail: `${path} is part of the in-app API. Use a signed-in session for it.`,
    });
    return;
  }

  // ---- rate limit (durable, shared across restarts) ---------------------
  const rate = await consumeRate(key.id, LIMIT);
  reply.header('x-ratelimit-limit', String(rate.limit));
  reply.header('x-ratelimit-remaining', String(rate.remaining));
  reply.header('x-ratelimit-window', '60s');

  if (!rate.allowed) {
    reply.header('retry-after', String(rate.retryAfterS));
    reply.code(429).send({
      error: 'rate_limited',
      detail: `This key may make ${rate.limit} requests per minute. Retry in ${rate.retryAfterS}s.`,
      retry_after_s: rate.retryAfterS,
      limit: rate.limit,
    });
    return;
  }

  // ---- monthly allowance -------------------------------------------------
  if (key.monthlyQuota && key.monthlyQuota > 0) {
    const used = await monthToDateCalls(key.id);
    reply.header('x-quota-limit', String(key.monthlyQuota));
    reply.header('x-quota-remaining', String(Math.max(0, key.monthlyQuota - used)));
    if (used >= key.monthlyQuota) {
      reply.code(429).send({
        error: 'quota_exceeded',
        detail: `This key has used ${used} of ${key.monthlyQuota} calls for this month.`,
        quota: key.monthlyQuota,
        used,
      });
      return;
    }
  }

  // ---- scope ------------------------------------------------------------
  if (rule.scope && !key.scopes.includes(rule.scope)) {
    reply.code(403).send({
      error: 'scope_not_allowed',
      detail: `This key was issued without the "${rule.scope}" scope.`,
      scope_required: rule.scope,
      scopes: key.scopes,
    });
  }
}

/** Written on the way out, so the caller is never made to wait for bookkeeping. */
export async function apiAudit(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const key = req.apiKey;
  if (!key) return;
  // Fastify measures this for us; no hand-rolled clock to get wrong.
  const took = Number((reply as { elapsedTime?: number }).elapsedTime ?? 0);
  // The ask route records what the model reported; anything else has no tokens.
  const usage = (reply as { usage?: { in: number; out: number } }).usage ?? null;
  void recordCall(key.tenantId, key.id, req.method, pathOf(req), reply.statusCode, took, usage, clientOf(req))
    .catch(() => {});
}
