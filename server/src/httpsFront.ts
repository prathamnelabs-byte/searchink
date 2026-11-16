/**
 * TLS in front of the API.
 *
 * The API listens on plain HTTP because a local install should not need a
 * certificate to work. The moment a key travels over a network, though, plain
 * HTTP hands that key to anyone on the path — so a second listener terminates
 * TLS and forwards to the local port.
 *
 * Certificates come from scripts/tls-local-ca.sh: a local authority, trusted by
 * this machine, issuing the leaf. If that has not been run the listener makes a
 * self-signed pair so TLS still works, and says so in the log.
 *
 * The edge also does the two jobs a proxy must do before an API faces a network:
 * it negotiates HTTP/2, caps concurrent connections, and throttles sources that
 * keep presenting bad credentials.
 */
import https from 'node:https';
import http2 from 'node:http2';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export interface TlsOptions {
  httpsPort: number;
  backendPort: number;
  dir: string;
  log: (msg: string) => void;
}

const MAX_CONNECTIONS = Math.max(10, Number(process.env.API_MAX_CONNECTIONS ?? 200));
const AUTH_FAIL_LIMIT = Math.max(3, Number(process.env.API_AUTH_FAILS_PER_MIN ?? 12));
const FAIL_WINDOW_MS = 60_000;

/** Failed credentials per client address, inside the current minute. */
const failures = new Map<string, number[]>();

function ensureCertificate(dir: string, log: (m: string) => void): { key: Buffer; cert: Buffer } | null {
  const certPath = path.join(dir, 'cert.pem');
  const keyPath = path.join(dir, 'key.pem');
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath,
      '-days', '825',
      '-subj', '/CN=searchink.local',
      '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ], { stdio: 'ignore' });
    log(`tls: no certificate found; made a SELF-SIGNED one in ${dir}.`);
    log('tls: run scripts/tls-local-ca.sh so clients can verify it properly.');
    return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
  } catch (e) {
    log(`tls: could not create a certificate (${(e as Error).message}); https not started`);
    return null;
  }
}

function clientOf(req: { socket: { remoteAddress?: string } }): string {
  return (req.socket.remoteAddress ?? 'unknown').replace(/^::ffff:/, '');
}

function tooManyFailures(ip: string, now: number): boolean {
  const recent = (failures.get(ip) ?? []).filter((t) => now - t < FAIL_WINDOW_MS);
  failures.set(ip, recent);
  return recent.length >= AUTH_FAIL_LIMIT;
}

export function startHttpsFront(opts: TlsOptions): http2.Http2SecureServer | null {
  const creds = ensureCertificate(opts.dir, opts.log);
  if (!creds) return null;

  const server = http2.createSecureServer({ ...creds, allowHTTP1: true }, (req, res) => {
    const ip = clientOf(req);
    const now = Date.now();

    // A source that keeps guessing keys is refused before it reaches the engine.
    if (tooManyFailures(ip, now)) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '60' });
      res.end('{"error":"too_many_failed_authentications"}');
      return;
    }

    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: opts.backendPort,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, 'x-forwarded-proto': 'https', 'x-forwarded-for': ip },
      },
      (up) => {
        if (up.statusCode === 401 || up.statusCode === 403) {
          const mine = failures.get(ip) ?? [];
          mine.push(now);
          failures.set(ip, mine.slice(-AUTH_FAIL_LIMIT * 2));
        }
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

  server.maxConnections = MAX_CONNECTIONS;
  server.on('error', (e) => opts.log(`tls: listener failed: ${e.message}`));
  server.listen(opts.httpsPort, '0.0.0.0', () => {
    opts.log(`tls: https://0.0.0.0:${opts.httpsPort} (h2 + h1.1) -> 127.0.0.1:${opts.backendPort}`
      + ` | max ${MAX_CONNECTIONS} connections`);
  });
  return server;
}
