# Nelabs Search

A permission-aware internal search platform for NeLabs AI, with a real backend
replacing the mocked interactions in the frontend prototype.

Built to the plan in `Nelabs-Search-Implementation-Plan-v3.docx`.
**Current status: Phase 0 (walking skeleton) complete.**

## Layout

```
server/          Node + TypeScript API
  src/routes/    health, me, search
  src/services/  session, ingest, chunk, adapters/
  src/workers/   ingestOnce
  migrations/    node-pg-migrate migrations
  test/          unit tests
web/             the frontend (single-file HTML)
infra/           local database, deployment, verification
```

## Quick start

```bash
# 1. Development database (self-contained PostgreSQL + pgvector, no admin needed)
./infra/local-db.sh start

# 2. API
cd server
npm install
npm run migrate      # create the schema
npm run seed         # one tenant, one user, one group
npm run build
npm start            # http://127.0.0.1:8790

# 3. Ingest the watched folder, then open http://127.0.0.1:8790/
npm run ingest
```

`GET /auth/login` establishes a session. With no OIDC credentials configured it
uses the single development user that the plan explicitly allows as a fallback.

## Verify

```bash
./infra/verify-phase0.sh     # runs every Phase 0 "Done when" criterion
cd server && npm test        # adapter and chunker unit tests
```

## Endpoints (Appendix B)

| Method | Endpoint | Phase |
|---|---|---|
| GET | `/health` | 0 |
| GET | `/auth/login`, POST `/auth/logout` | 0 |
| GET | `/api/v1/me` | 0 |
| GET | `/api/v1/search` | 0 |

Later phases add the remaining endpoints. Nothing outside Appendix B is
introduced without flagging it.

## Environment

Copy `server/.env.example` to `server/.env`. Real OIDC activates automatically
once `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and `OIDC_REDIRECT_URI` are set —
no code change is needed.

## Deployment

See Appendix C of the plan. On the NeLabs VPS this service takes **its own port
and its own PM2 process**; it does not share `/api/*` on port 80, which already
belongs to pa-brain. Streaming routes require `flush_interval -1` in Caddy or
Server-Sent Events are buffered.

## Repository layout (added when published)

```
site/            the public website (searchink.in) — static, no build step
docs/            design + security notes
scripts/         maintenance scripts
```

Deliberately excluded from this repo: `node_modules/`, `.env`, `.data/`
(local Postgres data directory), `dist-portable/` (build artifact) and the
video/packaging tooling. Nothing tracked here contains a credential.

