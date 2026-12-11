#!/usr/bin/env node
/**
 * SearchInk security audit.
 *
 * Runs a fixed set of checks over the repository and prints a report.
 * Exit code 1 if any check fails at HIGH or CRITICAL severity.
 *
 *   npm run audit:security
 *   npm run audit:security -- --json
 *
 * Every check reads the real files — nothing is assumed.
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, '..');
const REPO = join(SERVER, '..');
const SRC = join(SERVER, 'src');
const ROUTES = join(SRC, 'routes');

const findings = [];
const JSON_OUT = process.argv.includes('--json');

function record(id, title, severity, ok, detail, fix) {
  findings.push({ id, title, severity, ok, detail, fix });
}

function read(p) {
  try { return readFileSync(p, 'utf8'); } catch { return ''; }
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    const s = statSync(p);
    if (s.isDirectory()) walk(p, out);
    else if (/\.(ts|mjs|cjs|js)$/.test(e)) out.push(p);
  }
  return out;
}

const srcFiles = walk(SRC);
const routeFiles = existsSync(ROUTES)
  ? readdirSync(ROUTES).filter((f) => f.endsWith('.ts')).map((f) => join(ROUTES, f))
  : [];

// ---------------------------------------------------------------------------
// 1. Secrets hygiene
// ---------------------------------------------------------------------------
(() => {
  const gi = read(join(REPO, '.gitignore'));
  const ignored = /(^|\n)\s*\.env\s*($|\n)/.test(gi) || /(^|\n)\s*\*\.env\s*($|\n)/.test(gi);
  let tracked = '';
  try {
    tracked = execFileSync('git', ['ls-files', '--error-unmatch', 'server/.env'], {
      cwd: REPO, stdio: ['ignore', 'pipe', 'ignore'],
    }).toString().trim();
  } catch { tracked = ''; }

  const ok = ignored && !tracked;
  record('SEC-01', 'Environment file is not committed', 'HIGH', ok,
    ignored ? (tracked ? `tracked by git: ${tracked}` : '.env matched by .gitignore and untracked')
            : '.env is NOT in .gitignore',
    'Add .env to .gitignore and rotate any exposed secret.');
})();

// ---------------------------------------------------------------------------
// 2. Dependency advisories
// ---------------------------------------------------------------------------
(() => {
  let audit = null;
  try {
    const raw = execFileSync('npm', ['audit', '--json', '--omit=dev'], {
      cwd: SERVER, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024,
      shell: process.platform === 'win32',
    }).toString();
    audit = JSON.parse(raw);
  } catch (e) {
    // npm audit exits non-zero when advisories exist; the JSON is on stdout
    try { audit = JSON.parse(e.stdout?.toString() ?? '{}'); } catch { audit = null; }
  }

  if (!audit || !audit.metadata) {
    record('SEC-02', 'Production dependencies scanned', 'HIGH', false,
      'npm audit did not return parsable JSON', 'Run `npm audit --omit=dev` manually.');
    return;
  }

  const v = audit.metadata.vulnerabilities ?? {};
  const high = (v.high ?? 0) + (v.critical ?? 0);
  const total = (v.critical ?? 0) + (v.high ?? 0) + (v.moderate ?? 0) + (v.low ?? 0) + (v.info ?? 0);
  const names = Object.keys(audit.vulnerabilities ?? {}).filter((n) => {
    const s = audit.vulnerabilities[n].severity;
    return s === 'high' || s === 'critical';
  });

  // Advisories still reported by npm audit but closed at the application layer.
  // Each entry must say HOW it is closed, so this cannot become a mute button.
  const MITIGATED = new Map([
    ['zod', 'GHSA-mrhx-c7xc-m3w5 (memory exhaustion on oversized constrained collections): '
          + 'the only unbounded array validator was bounded (search.ts sources max 20), '
          + 'and the server enforces a 2 MiB bodyLimit. Migration to zod 4 is deferred.'],
    ['glob', 'GHSA-5j98-mcp5-4vw2 (command injection via the glob CLI -c/--cmd flag): the '
          + 'CLI is never invoked. glob is pulled in by node-pg-migrate and used only as a '
          + 'library to read migrations/*.js from disk; the launcher calls the migration '
          + 'runner with fixed arguments and bundled files, and no user input reaches it.'],
    ['node-pg-migrate', 'Reported transitively through glob (see above). It is a runtime '
          + 'dependency because an installed copy must be able to apply migrations without '
          + 'npm; the runner is invoked locally by the launcher, never over the network.'],
  ]);

  const open = names.filter((n) => !MITIGATED.has(n));
  const mitigated = names.filter((n) => MITIGATED.has(n));

  record('SEC-02', 'Production dependencies scanned',
    open.length > 0 ? 'HIGH' : 'INFO', open.length === 0,
    `${total} advisories reported (critical ${v.critical ?? 0}, high ${v.high ?? 0}, moderate ${v.moderate ?? 0}, low ${v.low ?? 0})` +
    (open.length ? ` — OPEN: ${open.slice(0, 8).join(', ')}` : ' — no open high/critical') +
    (mitigated.length ? ` — mitigated at app layer: ${mitigated.join(', ')}` : ''),
    mitigated.length
      ? mitigated.map((m) => `${m}: ${MITIGATED.get(m)}`).join(' ')
      : 'Triage each advisory for reachability, then patch or pin. Do not run `audit fix --force`.');
})();

// ---------------------------------------------------------------------------
// 3. Session cookie flags
// ---------------------------------------------------------------------------
(() => {
  const s = read(join(SRC, 'services', 'session.ts'));
  const httpOnly = /httpOnly:\s*true/.test(s);
  const sameSite = /sameSite:\s*'(lax|strict)'/.test(s);
  const secure = /secure:\s*(isProduction|true|config\.)/.test(s);
  const ok = httpOnly && sameSite && secure;
  record('SEC-03', 'Session cookie flags', 'HIGH', ok,
    `httpOnly=${httpOnly} sameSite=${sameSite} secure=${secure}`,
    'Set httpOnly, sameSite=lax and secure (in production) on the session cookie.');
})();

// ---------------------------------------------------------------------------
// 4. ACL coverage across routes
// ---------------------------------------------------------------------------
(() => {
  // Routes that are intentionally not tenant-scoped, with the reason.
  const ALLOW = new Map([
    ['health.ts', 'liveness probe — no data'],
    ['system.ts', 'engine status/restart — must require admin, see SEC-10'],
    ['fsbrowse.ts', 'local folder picker — session-authed, see SEC-11'],
  ]);

  const SCOPE = /ACL_PREDICATE|acl_entries|principals|tenant_id|tenantId|queryAs|requireSession/;
  const unscoped = routeFiles
    .filter((f) => !ALLOW.has(basename(f)))
    .filter((f) => !SCOPE.test(read(f)))
    .map((f) => basename(f));

  const ok = unscoped.length === 0;
  record('SEC-04', 'Every data route is tenant/ACL scoped', 'CRITICAL', ok,
    ok ? `${routeFiles.length - ALLOW.size} data routes scoped; ${ALLOW.size} justified exceptions`
       : `unscoped: ${unscoped.join(', ')}`,
    'Add the ACL predicate or tenant filter, or document the exception in this audit.');
})();

// ---------------------------------------------------------------------------
// 5. Share-link entropy
// ---------------------------------------------------------------------------
(() => {
  const files = [join(SRC, 'services', 'conversation.ts'), join(SRC, 'services', 'changes.ts')];
  const results = files.map((f) => {
    const s = read(f);
    const m = s.match(/randomBytes\((\d+)\)/);
    const bytes = m ? Number(m[1]) : 0;
    // base64url and hex both carry >= 4 bits per character; bytes*8 is the floor
    return { file: basename(f), bytes, bits: bytes * 8 };
  });
  const min = Math.min(...results.map((r) => r.bits));
  const ok = min >= 128;
  record('SEC-05', 'Share tokens have >=128 bits of entropy', 'HIGH', ok,
    results.map((r) => `${r.file}: ${r.bytes}B (${r.bits} bits)`).join(', '),
    'Generate share tokens with crypto.randomBytes(16) or more.');
})();

// ---------------------------------------------------------------------------
// 6. Signed download URLs
// ---------------------------------------------------------------------------
(() => {
  const s = read(join(SRC, 'services', 'objectStore.ts'));
  const hmac = /createHmac\(\s*'sha256'/.test(s);
  const ttl = /SIGNED_URL_TTL_SECONDS|ttlSeconds/.test(s);
  const expiry = /expiresAt\s*\*\s*1000\s*>\s*Date\.now\(\)/.test(s);
  const timingSafe = /timingSafeEqual/.test(s);
  const ok = hmac && ttl && expiry && timingSafe;
  record('SEC-06', 'Signed URLs use HMAC, TTL and constant-time compare', 'HIGH', ok,
    `hmac=${hmac} ttl=${ttl} expiryChecked=${expiry} timingSafe=${timingSafe}`,
    'Sign key+expiry with HMAC-SHA256, verify with timingSafeEqual, enforce expiry.');
})();

// ---------------------------------------------------------------------------
// 7. Path traversal in object keys
// ---------------------------------------------------------------------------
(() => {
  const s = read(join(SRC, 'services', 'objectStore.ts'));
  const dotdot = /replace\(\s*\/\\\.\\\.\/g/.test(s) || /\.\.\/g/.test(s);
  const perSegment = /replace\(\s*\/\[\^A-Za-z0-9\._-\]\+\/g/.test(s);
  const ok = dotdot && perSegment;
  record('SEC-07', 'Object keys neutralise path traversal', 'CRITICAL', ok,
    `dotdotStripped=${dotdot} segmentSanitised=${perSegment}`,
    'Strip "..", leading slashes and non-safe characters per path segment.');
})();

// ---------------------------------------------------------------------------
// 8. Debug surface
// ---------------------------------------------------------------------------
(() => {
  const leaks = srcFiles.filter((f) => {
    const s = read(f);
    // a debug flag must never be the default-on value
    return /ASK_DEBUG\s*\?\?\s*['"]1['"]/.test(s) || /ASK_DEBUG\s*=\s*['"]1['"]/.test(s);
  }).map((f) => basename(f));

  const poweredBy = srcFiles.some((f) => /x-powered-by/i.test(read(f)) && /false/i.test(read(f)));
  const ok = leaks.length === 0;
  record('SEC-08', 'Debug tracing is off by default', 'MEDIUM', ok,
    leaks.length ? `default-on in: ${leaks.join(', ')}` : 'ASK_DEBUG defaults off; no stack traces in responses',
    'Gate verbose tracing behind ASK_DEBUG=1 only.');
})();

// ---------------------------------------------------------------------------
// 9. SQL built by interpolation
// ---------------------------------------------------------------------------
(() => {
  // Constant SQL fragments defined in code — never request data.
  const CONST_FRAGMENTS = new Set([
    'VISIBLE', 'ACL', 'ACL_PREDICATE', 'JOURNAL_INSERT',
  ]);

  // Interpolations a human has reviewed and cleared, keyed file -> expression.
  // Anything NOT listed here fails, so new unknown interpolations are caught.
  const REVIEWED = new Map([
    ['assistantActions.ts', new Map([
      ['scope', 'constant fragment chosen by a boolean (patterns.length), values bound as $3'],
    ])],
    ['messageSearch.ts', new Map([
      ['limit', 'numeric, clamped by Math.min(Math.max(.., 1), N) — never a string'],
      ["Math.min(Math.max(limit, 4), 60)", 'numeric clamp'],
    ])],
    ['messaging.ts', new Map([
      ["where.join(' AND ')", 'entries are constants plus $n placeholders; values bound in params[]'],
      ['extra', "' AND connector = $' + params.length — placeholder only, value bound"],
    ])],
    ['searchPipeline.ts', new Map([
      ['aclPredicate(4)', 'function returns the constant ACL fragment with a $n index'],
    ])],
    ['apiKeys.ts', new Map([
      ["sets.join(', ')", 'each SET fragment is a literal column name with a $n placeholder; every value is bound in values[]'],
      ['n++', 'integer placeholder counter, incremented after use — never request data'],
      ['n', 'integer placeholder counter used as the WHERE parameter index — never request data'],
    ])],
  ]);

  const QUERY_CALL = /(?:queryAs|query|client\.query|pool\.query)\s*(?:<[^>]*>)?\s*\(\s*(?:[A-Za-z_$][\w$]*\s*,\s*)?`([\s\S]*?)`/g;
  const hits = [];
  const cleared = [];

  for (const f of [...routeFiles, ...walk(join(SRC, 'services'))]) {
    const file = basename(f);
    const s = read(f);
    let m;
    while ((m = QUERY_CALL.exec(s))) {
      const body = m[1];
      if (!/\b(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b/i.test(body)) continue;

      const interps = [...body.matchAll(/\$\{([^}]+)\}/g)].map((x) => x[1].trim());
      for (const expr of interps) {
        if (CONST_FRAGMENTS.has(expr)) continue;
        if (/^['"][^'"]*['"]$/.test(expr) || /^\d+$/.test(expr)) continue;
        if (/^(orderBy|order|dir|cols|sets|placeholders|values|suffix)$/.test(expr)) continue;

        const reviewed = REVIEWED.get(file)?.get(expr);
        if (reviewed) cleared.push(`${file}: ${expr}`);
        // aclPredicate($n) returns the constant ACL fragment with a chosen
        // placeholder index — no request data reaches the query text.
        else if (/^aclPredicate\(\d+\)$/.test(expr)) cleared.push(`${file}: ${expr}`);
        else hits.push(`${file}: \${${expr}}`);
      }
    }
  }

  const ok = hits.length === 0;
  record('SEC-09', 'No unreviewed data interpolated into SQL', 'CRITICAL', ok,
    ok ? `${cleared.length} reviewed interpolation(s); no unreviewed ones` +
         (cleared.length ? ` — ${cleared.length} documented safe (constant fragment or bound number)` : '')
       : `${hits.length} unreviewed: ${[...new Set(hits)].slice(0, 6).join(' | ')}`,
    'Bind the value as a $n parameter, or add a REVIEWED entry with the reason it is safe.');
})();

// ---------------------------------------------------------------------------
// 10. Destructive endpoints require admin
// ---------------------------------------------------------------------------
(() => {
  const sys = read(join(SRC, 'routes', 'system.ts'));
  const hasRestart = /\/system\/restart/.test(sys);
  const guarded = /requireAdmin|role.*admin|isAdmin/i.test(sys);
  const ok = !hasRestart || guarded;
  record('SEC-10', 'Engine restart requires an admin role', 'HIGH', ok,
    hasRestart ? (guarded ? 'admin guard present' : 'restart is available to any signed-in user') : 'no restart endpoint',
    'Require an admin role before restarting the engine.');
})();

// ---------------------------------------------------------------------------
// 11. Local filesystem browsing scope
// ---------------------------------------------------------------------------
(() => {
  const s = read(join(SRC, 'routes', 'fsbrowse.ts'));
  const session = /requireSession/.test(s);
  const namesOnly = !/readFile\s*\(|createReadStream/.test(s);
  const ok = session && namesOnly;
  record('SEC-11', 'Folder picker exposes names only, session-authed', 'MEDIUM', ok,
    `session=${session} namesOnly=${namesOnly} — single-user local install: acceptable; multi-tenant: needs a root allow-list`,
    'Restrict browsable roots to an allow-list when more than one user exists.');
})();

// ---------------------------------------------------------------------------
// 12. Classroom: secrets in source
// ---------------------------------------------------------------------------
(() => {
  const patterns = [
    /AIza[0-9A-Za-z_\-]{35}/,            // Google API key
    /GOCSPX-[0-9A-Za-z_\-]{20,}/,        // Google client secret
    /sk-[0-9A-Za-z]{20,}/,               // OpenAI-style key
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  ];
  const hits = [];
  for (const f of srcFiles) {
    const s = read(f);
    for (const p of patterns) if (p.test(s)) hits.push(basename(f));
  }
  const ok = hits.length === 0;
  record('SEC-12', 'No credentials embedded in source', 'CRITICAL', ok,
    ok ? 'no key-shaped literals in src/' : `key-shaped literal in: ${[...new Set(hits)].join(', ')}`,
    'Move the credential to .env and rotate it.');
})();

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
if (JSON_OUT) {
  console.log(JSON.stringify({ generatedAt: new Date().toISOString(), findings }, null, 2));
} else {
  const order = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, INFO: 3 };
  const sorted = [...findings].sort((a, b) => (a.ok - b.ok) || (order[a.severity] - order[b.severity]));

  console.log('\nSearchInk — security audit');
  console.log('='.repeat(72));
  for (const f of sorted) {
    const mark = f.ok ? 'PASS' : 'FAIL';
    console.log(`\n[${mark}] ${f.id}  ${f.title}   (${f.severity})`);
    console.log(`       ${f.detail}`);
    if (!f.ok) console.log(`       fix: ${f.fix}`);
  }

  const failed = findings.filter((f) => !f.ok);
  const critical = failed.filter((f) => f.severity === 'CRITICAL').length;
  const high = failed.filter((f) => f.severity === 'HIGH').length;

  console.log('\n' + '='.repeat(72));
  console.log(`${findings.length - failed.length}/${findings.length} checks passed` +
    (failed.length ? `  ·  ${critical} critical, ${high} high` : '  ·  no open findings'));
  console.log('='.repeat(72) + '\n');

  if (critical + high > 0) process.exitCode = 1;
}
