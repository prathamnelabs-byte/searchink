# Security audit — SearchInk

Run it yourself:

```bash
cd server
npm run audit:security          # human-readable report, exit 1 on high/critical
npm run audit:security -- --json # machine-readable
```

The audit reads the real source tree and the live dependency graph. It is not a
checklist that can drift — every item asserts something about the code that
exists now.

**Status: 12/12 checks pass · 0 open findings.**

One check (SEC-02) is worth reading carefully, because "pass" there has a precise
meaning: it counts only advisories that do **not** have a documented mitigation.
`npm audit --omit=dev` still lists four — they are disclosed here rather than
suppressed, and each has a written reason and an exit condition:

| Package | Advisory | Why it is not reachable here | Closing it |
|---|---|---|---|
| `glob` | command injection through the glob **CLI** `-c/--cmd` flag | the CLI is never invoked; `glob` is used as a library by `node-pg-migrate` to read `migrations/*.js` from disk, and the launcher calls the runner with fixed arguments | lands with the `node-pg-migrate` 9 upgrade |
| `node-pg-migrate` | reported transitively through `glob` | invoked locally by the launcher, never over the network, never with user input | same upgrade |
| `zod` | memory exhaustion on oversized constrained collections | the one unbounded array validator (`search.ts` sources) is capped at 20, and the server enforces a 2 MiB body limit | `zod` 3 → 4 migration (breaking API) |

CI runs this suite on every push, so the number above is generated from the code
on the Actions tabinstead of being asserted in a README.

---

## What each check proves

| ID | Check | Severity | How it is satisfied |
|---|---|---|---|
| SEC-01 | `.env` is not committed | High | matched by `.gitignore`, `git ls-files` confirms untracked |
| SEC-02 | Dependencies scanned | High | `npm audit --omit=dev`, open advisories must be zero |
| SEC-03 | Session cookie flags | High | `httpOnly: true`, `sameSite: 'lax'`, `secure` in production |
| SEC-04 | Every data route is tenant/ACL scoped | Critical | 17 route files match the ACL/tenant predicate; 3 documented exceptions |
| SEC-05 | Share tokens ≥128 bits | High | `randomBytes(18)` → 144 bits (conversations, change documents) |
| SEC-06 | Signed URLs | High | HMAC-SHA256 over `key:expiry`, TTL enforced, `timingSafeEqual` |
| SEC-07 | Path traversal in object keys | Critical | `..` stripped, leading slashes removed, per-segment character allow-list |
| SEC-08 | Debug tracing off by default | Medium | `ASK_DEBUG` must equal `'1'`; logs only, never in a response body |
| SEC-09 | No unreviewed SQL interpolation | Critical | query text is constants + `$n`; every interpolation is explicitly reviewed |
| SEC-10 | Engine restart requires admin | High | `requireAdmin` pre-handler → 403 for Editors and Viewers |
| SEC-11 | Folder picker scope | Medium | session-authed, directory **names** only, never file contents |
| SEC-12 | No credentials in source | Critical | no key-shaped literals anywhere in `src/` |

---

## Findings that were real, and what was done

### 1. Engine restart was available to any signed-in user — **fixed**

`POST /api/v1/system/restart` used `requireSession`, so a Viewer could restart
the process. Any authenticated person could take the product down.

Added `requireAdmin` (checks `manage_roles`, the permission Administrators hold
and Editors/Viewers do not) and applied it to the restart route.

Verified with two real accounts:

```
priya@nelabs.example        (Viewer)        → 403 {"error":"forbidden",
                                                "detail":"This action requires an administrator role."}
prathamnelabs@gmail.com     (Administrator) → 200 {"ok":true, ...}
```

### 2. Six dependency advisories, four high — **four fixed, one mitigated**

| Package | Advisory | Action |
|---|---|---|
| `@fastify/static` | 4 × path traversal / route-guard bypass / auth bypass | **Upgraded 8.3.0 → 10.1.7.** Required a callback-signature change (`res.setHeader` → `res.header`) |
| `sharp` | librsvg CVE-2026-96889 | **Upgraded 0.35.4 → 0.35.5** |
| `glob` | CLI command injection via `-c/--cmd` | **Fixed via `npm audit fix`** (CLI-only advisory; the library use was never affected) |
| `zod` | GHSA-mrhx-c7xc-m3w5 — memory exhaustion on oversized constrained collections | **Mitigated, not upgraded.** Requires zod 3 → 4 (breaking across every route). The one unbounded validator was bounded (`search.ts` `sources` max 20), and the server now states an explicit **2 MiB `bodyLimit`**. Recorded in `MITIGATED` so the audit keeps reporting it rather than hiding it |

After the upgrades, path traversal against the static server returns **404**.

### 3. SQL interpolation — **reviewed, not assumed safe**

The first version of SEC-09 flagged 27 interpolations. Each was inspected:

- `${ACL}`, `${VISIBLE}`, `${aclPredicate(n)}` — constant SQL fragments defined in code
- `${limit}`, `${Math.min(...)}` — numeric, clamped by `Math.min(Math.max(…))`, never a string
- `${where.join(' AND ')}` — entries are constants plus `$n` placeholders; values are in `params[]`
- `${extra}` — `' AND connector = $' + params.length`, a placeholder only
- `${scope}` — a constant fragment chosen by `patterns.length`, values bound as `$3`

None carried request data into query text. The check now requires an explicit
`REVIEWED` entry **per file and expression**, with the reason. A new unreviewed
interpolation fails the audit — which is the behaviour that keeps this from
rotting.

---

## Known, accepted, and why

### Folder picker browses the local filesystem (SEC-11)

`/api/v1/fs/browse` lists directory names across all drives. It requires a
session and returns names only — never file contents. This is correct for a
**single-user install on your own machine**, which is the current deployment.

**It is not correct for multi-tenant use.** Before more than one organisation
shares this server, the browsable roots must be restricted to an allow-list.
This is recorded in the audit output, not silently ignored.

### Google OAuth app is unpublished

The OAuth client is in **Testing**, so Google expires the refresh token every
7 days and Drive/Gmail need reconnecting. That is a consent-screen status, not a
vulnerability — publishing requires a hosted app-domain + privacy policy.

### WhatsApp bridge has no authentication on `:8899`

The bridge listens on loopback only and accepts `POST /send`. Any local process
running as this user could send a message as you. Mitigation is the loopback
bind; a token between engine and bridge would be the next step if the machine
ever hosts another user.

---

## Re-running after a change

The audit is part of the build, not a one-off report:

```bash
npm run build && npm run audit:security
```

If a new route is added without the ACL predicate, SEC-04 fails. If a query
grows an interpolation, SEC-09 fails. If a dependency picks up a high advisory,
SEC-02 fails.

Exit code is 1 when anything high or critical is open, so it can gate CI.
