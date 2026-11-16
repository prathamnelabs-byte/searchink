/**
 * A public door that opens onto the API and nothing else.
 *
 * The engine's own port serves the browser app, and that app accepts a
 * development sign-in without a password. Publishing that port would publish the
 * workspace. This listener answers only under `/api/v1/`, where every request
 * must carry a key, and returns 404 for everything else — so a tunnel can be
 * pointed here without exposing the UI, the login route, or any static file.
 *
 * It binds to 127.0.0.1: the tunnel runs on this machine, so nothing else needs
 * to reach it.
 */
import http from 'node:http';

export interface PublicApiOptions {
  port: number;
  backendPort: number;
  log: (msg: string) => void;
}

// `/health` is included because a tunnel and an uptime monitor both need a
// cheap, unauthenticated way to tell "the engine is up" from "the tunnel is
// broken". It reports status only — no counts, no names, no configuration.
const ALLOWED = /^\/(api\/v1\/[A-Za-z0-9/_.?=&%:-]*|health|docs|docs\/)$/i;

export function startPublicApi(opts: PublicApiOptions): http.Server {
  const server = http.createServer((req, res) => {
    const requested = req.url ?? '/';

    // Everything that is not the API is simply not there.
    if (!ALLOWED.test(requested)) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not_found","detail":"This endpoint serves the SearchInk API only."}');
      return;
    }

    // /docs is the reference page itself — no data in it, and a caller who has
    // the base URL should be able to read the contract without hunting.
    const url = requested === '/docs' || requested === '/docs/' ? '/api-docs.html' : requested;

    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: opts.backendPort,
        path: url,
        method: req.method,
        // Preserve the scheme Caddy observed. Forcing 'http' here made an
        // HTTPS request look like plaintext to everything downstream.
        headers: {
          ...req.headers,
          'x-forwarded-proto': (req.headers['x-forwarded-proto'] as string) || 'http',
          'x-searchink-public': '1',
        },
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );

    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end('{"error":"bad_gateway"}');
    });

    req.pipe(upstream);
  });

  server.on('error', (e) => opts.log(`public api: listener failed: ${e.message}`));
  server.listen(opts.port, '127.0.0.1', () => {
    opts.log(`public api: http://127.0.0.1:${opts.port}/api/v1/* only -> 127.0.0.1:${opts.backendPort}`);
  });
  return server;
}
