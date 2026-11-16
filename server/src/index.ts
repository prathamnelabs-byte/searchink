/**
 * Nelabs Search - API server.
 *
 * Phase 0 walking skeleton: health, identity, request context, ingest and the
 * first real search. Routes are exactly those in Appendix B; nothing extra is
 * invented.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';

import { config, isProduction, oidcConfigured } from './config.js';
import { closePool } from './db.js';
import { attachRequestContext } from './middleware/requestContext.js';
import { apiGuard, apiAudit } from './middleware/apiGuard.js';
import { apiJobRoutes } from './routes/apiJobs.js';
import { startHttpsFront } from './httpsFront.js';
import { startPublicApi } from './publicApi.js';
import { startRetentionLoop } from './services/apiLimits.js';
import { claimNextJob, finishJob, failJob, deliverCallback, requeueStale } from './services/apiJobs.js';
import { webhookSecretFor, recordCall } from './services/apiKeys.js';
import { usageStore } from './services/llm.js';
import { ask } from './services/assistant.js';
import { healthRoutes } from './routes/health.js';
import { meRoutes } from './routes/me.js';
import { documentRoutes, objectRoutes } from './routes/documents.js';
import { searchRoutes } from './routes/search.js';
import { sessionRoutes } from './services/session.js';
import { sourceRoutes } from './routes/sources.js';
import { openRoutes } from './routes/openFile.js';
import { dashboardRoutes } from './routes/dashboard.js';
import { graphRoutes } from './routes/graph.js';
import { fsBrowseRoutes } from './routes/fsbrowse.js';
import { mediaRoutes } from './routes/media.js';
import { assistantRoutes } from './routes/assistant.js';
import { systemRoutes } from './routes/system.js';
import { departmentRoutes } from './routes/departments.js';
import { platformRoutes } from './routes/platform.js';
import { accessRoutes } from './routes/access.js';
import { auditChangeRoutes } from './routes/auditChanges.js';
import { settingsRoutes } from './routes/settings.js';
import { workflowRoutes } from './routes/workflow.js';
import { conversationRoutes } from './routes/conversations.js';
import { volumeRoutes } from './routes/volumes.js';
import { apiKeyRoutes } from './routes/apiKeys.js';
import { mcpHttpRoutes } from './mcpHttp.js';
import { installIdempotency } from './middleware/idempotency.js';
import { rearmWatchers } from './services/localRoots.js';
import { startIndexScheduler } from './services/scheduler.js';
import { embedTexts } from './services/embeddings.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the onRequest hook; used to report took_ms. */
    startTime?: bigint;
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '../../web');

export async function buildApp() {
  const app = Fastify({
    logger: {
      level: isProduction ? 'info' : 'debug',
      transport: isProduction ? undefined : { target: 'pino-pretty' },
    },
    // The plan's deployment section puts this behind a reverse proxy, so the
    // client address must come from the forwarded header.
    trustProxy: true,
    // Explicit ceiling on request bodies. Fastify defaults to 1 MiB; stating it
    // makes the bound visible and independent of a dependency's default, which
    // is what keeps constrained-collection validators (zod GHSA-mrhx-c7xc-m3w5)
    // out of reach.
    bodyLimit: 2 * 1024 * 1024,
  });

  // A caller needs a bounded wait, not a socket that lives until the model
  // decides to finish. 180s covers the slowest grounded answer this engine
  // produces; past that the client gets a closed connection it can retry.
  app.server.requestTimeout = 180_000;
  app.server.headersTimeout = 60_000;

  await app.register(cookie);

  // Timing hook, so search can report took_ms without each route measuring.
  app.addHook('onRequest', async (req) => {
    req.startTime = process.hrtime.bigint();
  });

  // Task 0.10: populate req.user from the session on every request.
  // Another app (a quotation tool, a CRM widget, an internal bot) calls this API
  // from its own origin, so allow cross-origin calls that carry a key. Keys are
  // sent in a header rather than a cookie, so no credential is exposed to the
  // calling page and '*' is safe here.
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/v1/')) return;
    const origin = req.headers.origin;
    if (origin) {
      reply.header('access-control-allow-origin', origin);
      reply.header('vary', 'origin');
      reply.header('access-control-allow-headers', 'authorization, content-type, x-api-key');
      reply.header('access-control-allow-methods', 'GET, POST, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      reply.code(204).send();
    }
  });

  app.addHook('preHandler', attachRequestContext);
  // After auth, so a replay is scoped to the key that made the original call.
  await installIdempotency(app);
  // Runs after the identity is known: a key then meets its scopes and its rate limit.
  app.addHook('preHandler', apiGuard);
  app.addHook('onResponse', apiAudit);

  await app.register(healthRoutes);
  await app.register(sessionRoutes);
  await app.register(meRoutes);
  await app.register(searchRoutes);
  // Phase 3: file detail, glance, signed content, related.
  await app.register(documentRoutes);
  await app.register(objectRoutes);
  // Connected file sources: local folders + Google Drive (real-time search).
  await app.register(sourceRoutes);
  await app.register(openRoutes);
  // Dashboard shell: workspace summary, recents, suggestions, pins.
  await app.register(dashboardRoutes);
  // Graphify knowledge graph: build status, extraction, related files.
  await app.register(graphRoutes);
  // Folder browser for the connect flow (directory names only).
  await app.register(fsBrowseRoutes);
  // Images and videos: thumbnails, media detail, visual-index status.
  await app.register(mediaRoutes);
  // Assistant: grounded answers from the files, general answers when off-corpus.
  await app.register(assistantRoutes);
  await app.register(systemRoutes);
  await app.register(departmentRoutes);
  await app.register(platformRoutes);
  await app.register(accessRoutes);
  await app.register(auditChangeRoutes);
  await app.register(settingsRoutes);
  await app.register(workflowRoutes);
  // Conversations: indexed email and chat, browsable as threads.
  await app.register(conversationRoutes);
  // Removable and external storage.
  await app.register(volumeRoutes);
  await app.register(apiKeyRoutes);
  await app.register(mcpHttpRoutes);
  await app.register(apiJobRoutes);

  // Re-arm folder watchers for sources connected in an earlier run.
  void rearmWatchers().then((n) => {
    if (n) app.log.info({ watchers: n }, 'local file watchers re-armed');
    // Keep the index current on a timer as well as on change events.
    startIndexScheduler(app);
  }).catch(() => undefined);

  // Serve the existing frontend so the browser and the API are same-origin.
  // That removes CORS from the picture entirely - the same decision the NeLabs
  // PA stack made, and the reason its dashboards use relative API paths.
  await app.register(fastifyStatic, {
    root: WEB_ROOT,
    prefix: '/',
    index: ['index.html'],
    // Never let a stale cached shell hide a new build during development.
    cacheControl: isProduction,
    // Explicit no-store for the HTML shell: without it the browser may reuse
    // index.html heuristically, which is how a rebuilt UI kept looking stale.
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('.html')) res.header('cache-control', 'no-store, must-revalidate');
    },
  });

  // A typed 404 rather than Fastify's default, so the frontend can tell a
  // missing route from a server fault. Shared chats are the one exception: the
  // link must open the app, which then reads the token from the path.
  app.setNotFoundHandler(async (req, reply) => {
    if (/^\/share\/[A-Za-z0-9_-]{16,}$/.test(req.url)) {
      return reply.type('text/html').sendFile('index.html');
    }
    return reply.code(404).send({ error: 'not_found', path: req.url });
  });

  return app;
}

// A database that disappears should not take the engine with it.
//
// Postgres aborts under memory pressure (0xC0000142). Without these handlers the
// pool error surfaces as an unhandled rejection, Node exits, and the browser sees
// a connection error until something restarts the process. Logging and carrying on
// leaves the engine degraded instead — and it recovers by itself when the database
// comes back.
process.on('unhandledRejection', (err) => {
  console.error('[searchink] unhandled rejection (kept alive):', err);
});
process.on('uncaughtException', (err) => {
  console.error('[searchink] uncaught exception (kept alive):', err);
});

async function main(): Promise<void> {
  const app = await buildApp();
  try {
    await app.listen({ port: config.PORT, host: '0.0.0.0' });
    app.log.info(
      { port: config.PORT, oidc: oidcConfigured ? 'configured' : 'dev-user fallback' },
      'nelabs-search listening',
    );
  } catch (err) {
    app.log.error(err);
    await closePool();
    process.exit(1);
  }

  const log = (m: string) => app.log.info(m);

  // ---- API background work -------------------------------------------------
  // Jobs are claimed in-process with SKIP LOCKED, so a restart mid-flight leaves
  // the row 'running' rather than losing it, and a second engine cannot double-run
  // the same job.
  void requeueStale(10)
    .then((n) => { if (n) log(`jobs: re-queued ${n} abandoned job(s)`); })
    .catch(() => {});

  let working = 0;
  setInterval(() => {
    if (working >= 2) return;
    working += 1;
    void (async () => {
      try {
        const job = await claimNextJob();
        if (!job) return;
        try {
          // The job runs here, not inside the HTTP request that accepted it, so
          // the request's usage scope has already closed. Without its own scope
          // the model call would be invisible to metering — which is exactly how
          // async work ended up costing tokens nobody could see.
          const usageAcc = { in: 0, out: 0 };
          const startedJob = Date.now();
          const ans = await usageStore.run(usageAcc, () => ask({
            tenantId: job.tenant_id,
            userId: job.user_id,
            principals: job.principals,
            q: job.question,
            persist: !job.key_id,
          }));
          await finishJob(job.id, ans.answer, ans.evidence);
          if (job.key_id) {
            void recordCall(
              job.tenant_id, job.key_id, 'JOB', `/api/v1/jobs/${job.id}`, 200,
              Date.now() - startedJob, usageAcc,
            ).catch(() => {});
          }
          if (job.callback_url) {
            const secret = job.key_id ? await webhookSecretFor(job.key_id).catch(() => null) : null;
            void deliverCallback(
              job.callback_url,
              { job_id: job.id, status: 'done', answer: ans.answer, evidence: ans.evidence },
              log,
              secret,
            );
          }
        } catch (e) {
          const msg = (e as Error).message ?? String(e);
          await failJob(job.id, msg).catch(() => {});
          if (job.callback_url) {
            const secret = job.key_id ? await webhookSecretFor(job.key_id).catch(() => null) : null;
            void deliverCallback(job.callback_url, { job_id: job.id, status: 'failed', error: msg }, log, secret);
          }
        }
      } catch {
        // A database blip must not stop the worker; the next tick retries.
      } finally {
        working -= 1;
      }
    })();
  }, 2000).unref?.();

  // Audit rows do not grow forever.
  startRetentionLoop(log);

  // A tunnel points here, not at the app: only /api/v1/* is answered.
  if (process.env.PUBLIC_API !== 'off') {
    startPublicApi({
      port: Number(process.env.PUBLIC_API_PORT ?? 8793),
      backendPort: config.PORT,
      log,
    });
  }

  // Keys must not cross a network in clear text.
  if (process.env.API_HTTPS !== 'off') {
    startHttpsFront({
      httpsPort: Number(process.env.API_HTTPS_PORT ?? 8792),
      backendPort: config.PORT,
      // Resolve from the repository root, not the process cwd: the engine is
      // started from `server/`, so a relative path pointed at `server/.data/tls`
      // and ignored the certificate issued by scripts/tls-local-ca.sh.
      dir: process.env.API_TLS_DIR ?? path.resolve(__dirname, '..', '..', '.data', 'tls'),
      log,
    });
  }

  // Warm the embedding model before anyone searches.
  //
  // Loading the local ONNX model is a one-off ~90s cost. Paying it on the first
  // real query makes a freshly updated engine look broken — the first search
  // after a restart took 109s, then 0.8s once warm. Doing it here, in the
  // background and after listen(), keeps startup responsive while making the
  // first search feel like every other search.
  void (async () => {
    const started = Date.now();
    try {
      await embedTexts(['warm up']);
      app.log.info({ took_ms: Date.now() - started }, 'embedding model warm');
    } catch (err) {
      app.log.warn({ err }, 'embedding warm-up failed; first search will be slow');
    }
  })();

  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      app.close().then(() => closePool()).then(() => process.exit(0));
    });
  }
}

// Only start when run directly, so tests can import buildApp without listening.
const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]).startsWith(path.resolve(__dirname));

if (invokedDirectly) {
  void main();
}
